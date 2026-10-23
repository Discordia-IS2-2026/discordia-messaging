import { connect } from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import type { Logger } from 'pino';

/** Declara topología y/o registra consumidores sobre un channel recién abierto. */
export type ChannelSetup = (channel: Channel) => Promise<void>;

export interface RabbitMQConnectionOptions {
  connector?: typeof connect;
  /** Espera antes del primer reintento; se duplica en cada fallo hasta maxReconnectDelayMs. */
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  prefetch?: number;
  /** Dedicated publishers need broker confirms; consumers keep ordinary channels. */
  confirm?: boolean;
}

/**
 * Conexión a RabbitMQ con reconexión automática (mismo enfoque que
 * discordia-notifications, src/infra/rabbitmq/connection.ts).
 *
 * - Un solo channel compartido para publicar y consumir.
 * - Cada ChannelSetup registrado (exchanges, colas, bindings, consumers) se
 *   vuelve a aplicar en cada reconexión: después de un reinicio del broker todo
 *   se recrea solo, con un channel nuevo.
 * - start() nunca tira: si el broker no está (orden de arranque de docker
 *   compose), el servicio arranca igual y reintenta en segundo plano, con
 *   backoff exponencial y tope, sin límite de intentos.
 * - Un channel cerrado por el broker no se reabre solo: se cierra la conexión
 *   para reconstruir todo.
 * - Recién cuenta como conectada cuando terminaron todos los setups: /readyz no
 *   da 200 con la topología o los consumers a medio aplicar.
 * - close() corta los reintentos.
 */
export class RabbitMQConnection {
  private model?: ChannelModel;
  private channel?: Channel;
  private readonly setups: ChannelSetup[] = [];
  private stopped = true;
  /** Reintentos desde la última conexión buena (o desde el arranque). */
  private attempts = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private readonly connector: typeof connect;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly prefetch: number;
  private readonly confirm: boolean;

  constructor(
    private readonly url: string,
    private readonly logger: Logger,
    options: RabbitMQConnectionOptions = {},
  ) {
    this.connector = options.connector ?? connect;
    this.initialReconnectDelayMs = options.initialReconnectDelayMs ?? 1000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
    this.prefetch = options.prefetch ?? 10;
    this.confirm = options.confirm ?? false;
  }

  /**
   * Registra un setup para todas las conexiones. Si ya hay una, lo aplica de
   * inmediato; si eso falla, no tira: reconstruye la conexión, que lo reaplica.
   */
  async addSetup(setup: ChannelSetup): Promise<void> {
    this.setups.push(setup);
    const { channel, model } = this;
    if (!channel || !model) return;
    try {
      await setup(channel);
    } catch (error) {
      this.logger.warn({ err: error }, 'RabbitMQ setup failed; rebuilding the connection');
      await model.close().catch(() => undefined);
    }
  }

  /** Primer intento de conexión (espera a que termine); si falla, sigue reintentando. Nunca tira. */
  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await this.connect();
  }

  /** Channel listo para publicar, o undefined si no hay conexión (o se está reconectando). */
  getChannel(): Channel | undefined {
    return this.channel;
  }

  isConnected(): boolean {
    return this.channel !== undefined;
  }

  /** Round trip real contra el broker (abre y cierra un channel). Lo usa /readyz. */
  async ping(): Promise<void> {
    const { model, channel } = this;
    if (!model || !channel) throw new Error('RabbitMQ is not connected');
    const probe = await model.createChannel();
    await probe.close();
  }

  async close(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const model = this.model;
    this.model = undefined;
    this.channel = undefined;
    try {
      await model?.close();
    } catch (error) {
      this.logger.warn({ err: error }, 'error closing RabbitMQ connection');
    }
  }

  private async connect(): Promise<void> {
    let model: ChannelModel | undefined;
    try {
      model = await this.connector(this.url);
      if (this.stopped) {
        await model.close().catch(() => undefined);
        return;
      }
      const current = model;
      // Sin listener de 'error', amqplib lo emite como excepción no manejada y
      // tira el proceso. Después de un error siempre llega 'close'.
      current.on('error', (err: unknown) => this.logger.warn({ err }, 'RabbitMQ connection error'));
      current.on('close', () => this.handleClose(current));
      this.model = current;

      const channel = this.confirm
        ? await current.createConfirmChannel()
        : await current.createChannel();
      channel.on('error', (err: unknown) => this.logger.warn({ err }, 'RabbitMQ channel error'));
      channel.on('close', () => {
        if (this.model === current && !this.stopped) void current.close().catch(() => undefined);
      });
      await channel.prefetch(this.prefetch);

      // Por índice: un setup agregado mientras se aplican los demás también corre
      // (addSetup no lo aplica porque this.channel todavía no está).
      for (let index = 0; index < this.setups.length; index++) {
        await this.setups[index]!(channel);
      }
      // Se cayó mientras se aplicaban los setups: handleClose ya programó el reintento.
      if (this.model !== current) return;

      this.channel = channel;
      if (this.attempts > 0) {
        this.logger.info({ attempt: this.attempts }, 'reconnected to RabbitMQ');
      } else {
        this.logger.info('connected to RabbitMQ');
      }
      this.attempts = 0;
    } catch (error) {
      this.logger.warn(
        { err: error, attempt: this.attempts },
        'could not connect to RabbitMQ; will retry',
      );
      if (model && this.model === model) {
        this.model = undefined;
        this.channel = undefined;
      }
      await model?.close().catch(() => undefined);
      this.scheduleReconnect();
    }
  }

  private handleClose(model: ChannelModel): void {
    if (this.model !== model) return;
    const wasConnected = this.channel !== undefined;
    this.model = undefined;
    this.channel = undefined;
    if (this.stopped) return;
    if (wasConnected) this.logger.warn('RabbitMQ connection lost; reconnecting');
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delayMs = Math.min(
      this.maxReconnectDelayMs,
      this.initialReconnectDelayMs * 2 ** Math.min(this.attempts, 16),
    );
    this.attempts++;
    this.logger.info({ delayMs, attempt: this.attempts }, 'scheduling RabbitMQ reconnection');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, delayMs);
  }
}
