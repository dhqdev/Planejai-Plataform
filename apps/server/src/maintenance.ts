import { config } from "./config.js";
import { query } from "./db/pool.js";
import { purgeExpiredStatus } from "./feed.js";
import { getSettings } from "./settings.js";
import { moveBlobsToStorage, purgeStorageTrash, relocateLegacyObjects } from "./storage.js";

/**
 * Limpeza periódica (de hora em hora, no worker):
 * - mensagens com mais de MESSAGE_RETENTION_HOURS são apagadas, sem resumo e sem IA
 *   (a memória curta no Redis expira sozinha no mesmo prazo; gastos, memórias e lembretes ficam);
 * - o texto dos logs de execução sai depois de LOG_CONTENT_HOURS (fica só custo/tempo/modelo);
 * - logs de execução e gravações antigas saem depois de EXECUTION_RETENTION_DAYS;
 * - com storage S3 ligado: apaga do bucket o que saiu do banco e leva até 50 arquivos do bytea para o bucket.
 */
export async function purgeOld(log?: { info: (...a: any[]) => void; error: (...a: any[]) => void }) {
  const hours = config.MESSAGE_RETENTION_HOURS;
  const msgs = await query("DELETE FROM messages WHERE created_at < now() - make_interval(hours => $1) AND processed = true", [hours]);
  // Conversa não fica guardada: depois de LOG_CONTENT_HOURS o log perde o texto e fica só a métrica
  const scrubbed = await query(
    `WITH old AS (
       UPDATE executions SET input = NULL, output = NULL, content_purged = true
        WHERE NOT content_purged AND started_at < now() - make_interval(hours => $1) RETURNING id
     )
     UPDATE execution_steps s SET input = NULL, output = NULL FROM old WHERE s.execution_id = old.id`,
    [config.LOG_CONTENT_HOURS],
  );
  await closeOrphanRuns();
  // rede social: status vencido (24h) sai com a foto e a lista de quem viu
  await purgeExpiredStatus().catch((err) => log?.error({ err }, "falha ao apagar status vencidos"));
  // perfil oficial do Planejai: posts de partida e espelho do blog e do status do WhatsApp
  const { syncOfficialFeed } = await import("./feed-oficial.js");
  await syncOfficialFeed().catch((err) => log?.error({ err }, "falha ao postar no perfil oficial da rede"));
  const { purgeMeets } = await import("./meet.js");
  await purgeMeets().catch((err) => log?.error({ err }, "falha na limpeza das reuniões"));
  const { purgeUber } = await import("./uber.js");
  await purgeUber().catch((err) => log?.error({ err }, "falha na limpeza das corridas da Uber"));
  const { expireErrands } = await import("./errands.js");
  await expireErrands().catch((err) => log?.error({ err }, "falha ao vencer recados"));
  const execs = await query("DELETE FROM executions WHERE started_at < now() - make_interval(days => $1)", [config.EXECUTION_RETENTION_DAYS]);
  const files = await query("DELETE FROM media_files WHERE created_at < now() - make_interval(days => $1)", [config.EXECUTION_RETENTION_DAYS]);
  // objetos do bucket cujas linhas saíram (agora, em cascata com as execuções, ou quando a pessoa foi apagada)
  const trashed = await purgeStorageTrash(1000).catch((err) => (log?.error({ err }, "falha ao apagar arquivos do storage"), 0));
  // storage ligado: leva aos poucos o que ainda está no banco (bytea) para o bucket
  const movedToStorage = await moveBlobsToStorage(50).catch((err) => (log?.error({ err }, "falha ao mover arquivos para o storage"), 0));
  // objetos do formato antigo (documents/, media/) vão para as pastas arquivos/ do bucket, aos poucos
  const relocated = await relocateLegacyObjects(200).catch((err) => (log?.error({ err }, "falha ao arrumar as pastas do storage"), 0));
  // lembrete que já passou ou foi cancelado não serve mais para nada
  // conversa com contatos da tela Recados: só o último mês
  await query("DELETE FROM contact_messages WHERE created_at < now() - interval '30 days'").catch(() => {});
  // chat do app: a conversa fica 90 dias na tela; foto, áudio e arquivo saem depois de 30 (fica o nome)
  await query("DELETE FROM app_chat WHERE created_at < now() - interval '90 days'").catch(() => {});
  await query("UPDATE app_chat SET data = NULL WHERE data IS NOT NULL AND created_at < now() - interval '30 days'").catch(() => {});
  await query("DELETE FROM wa_polls WHERE created_at < now() - interval '1 day'").catch(() => {});
  const rems = await query("DELETE FROM reminders WHERE status IN ('done', 'cancelled') OR (status = 'failed' AND created_at < now() - interval '7 days')");
  const out = { messages: msgs.rowCount ?? 0, logSteps: scrubbed.rowCount ?? 0, executions: execs.rowCount ?? 0, files: files.rowCount ?? 0, reminders: rems.rowCount ?? 0, trashed, movedToStorage, relocated };
  log?.info(out, "limpeza de dados antigos");
  return out;
}

/**
 * Execução que ficou "rodando" depois do prazo máximo morreu junto com o processo (deploy, queda):
 * sem isso ela aparecia para sempre como "rodando agora" em Execuções e fora das médias.
 */
export async function closeOrphanRuns() {
  const { maxExecutionMinutes } = await getSettings();
  const r = await query(
    `WITH dead AS (
       UPDATE executions SET status = 'error', error = 'Interrompida: o processo reiniciou no meio (deploy ou queda)', finished_at = now(),
              duration_ms = LEAST((EXTRACT(EPOCH FROM (now() - started_at)) * 1000)::bigint, 2147483647)::int
        WHERE status = 'running' AND started_at < now() - make_interval(mins => $1) RETURNING id
     )
     UPDATE execution_steps s SET status = 'error', error = 'Interrompido junto com a execução' FROM dead WHERE s.execution_id = dead.id AND s.status = 'running'`,
    [Math.ceil(maxExecutionMinutes) + 10],
  );
  return r.rowCount ?? 0;
}
