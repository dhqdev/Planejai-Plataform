import type pg from "pg";
import { pool, query } from "../db/pool.js";
import type { Log, WaCommand } from "./types.js";

/** Usado pela API: manda um comando para o processo que segura a conexão. */
export async function sendWaCommand(cmd: WaCommand) {
  await query("SELECT pg_notify('wa_command', $1)", [JSON.stringify(cmd)]);
}

/** sem resposta do banco nesse tempo, a conexão do LISTEN é dada como morta */
const PING_TIMEOUT_MS = 5_000;

/**
 * LISTEN wa_command: comandos do dashboard (API). A conexão do LISTEN fica parada esperando, e a rede do
 * Swarm (IPVS) derruba conexão TCP ociosa em ~15 min sem avisar nenhum dos lados: o worker seguia achando
 * que escutava e os botões do painel (Gerar QR code) não chegavam mais. Por isso cada batida manda um
 * SELECT 1 por ela: mantém o tráfego (a rede não derruba) e, se não responder, abre outra.
 */
export class CommandListener {
  private client: pg.PoolClient | null = null;

  constructor(
    private readonly log: () => Log,
    private readonly onCommand: (cmd: WaCommand) => void,
  ) {}

  /** Garante o LISTEN ativo e vivo (confere com um ping); refaz se a conexão morreu. */
  async ensure() {
    const current = this.client;
    if (current) {
      if (await this.alive(current)) return;
      this.log().warn("conexão do LISTEN wa_command parou de responder; abrindo outra");
      this.drop(current, new Error("LISTEN wa_command sem resposta"));
    }
    const client = await pool.connect();
    client.on("error", (err) => {
      this.log().warn({ err }, "conexão do LISTEN wa_command caiu; refaço na próxima batida");
      this.drop(client, err);
    });
    // conexão do LISTEN fechada sem erro (banco reiniciado, proxy): sem isso os botões do painel paravam de chegar
    client.on("end", () => this.drop(client, new Error("LISTEN wa_command encerrado")));
    client.on("notification", (msg) => {
      if (msg.channel !== "wa_command" || !msg.payload) return;
      try {
        this.onCommand(JSON.parse(msg.payload) as WaCommand);
      } catch (err) {
        this.log().warn({ err }, "comando do painel inválido (wa_command)");
      }
    });
    try {
      await client.query("LISTEN wa_command");
    } catch (err) {
      this.drop(client, err as Error);
      throw err;
    }
    this.client = client;
  }

  private async alive(client: pg.PoolClient) {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        client.query("SELECT 1").then(() => true),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(false), PING_TIMEOUT_MS);
        }),
      ]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Solta a conexão uma vez só (erro e end podem chegar os dois) e destrói, para o pool não reaproveitar. */
  private released = new WeakSet<pg.PoolClient>();
  private drop(client: pg.PoolClient, err: Error) {
    if (this.client === client) this.client = null;
    if (this.released.has(client)) return;
    this.released.add(client);
    try {
      client.release(err);
    } catch {
      /* já devolvida */
    }
  }

  async stop() {
    const client = this.client;
    if (!client) return;
    this.client = null;
    await client.query("UNLISTEN wa_command").catch(() => {});
    if (this.released.has(client)) return;
    this.released.add(client);
    client.release();
  }
}
