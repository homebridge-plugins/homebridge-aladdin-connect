import { Logger } from 'homebridge';
import { randomUUID } from 'crypto';
import { connect, IClientOptions, MqttClient } from 'mqtt';

/** What the Genie app gets from GET /mqtt/token to sign in to its AWS IoT broker. */
export interface RealtimeCredentials {
  token: string;
  signature: string;
  /** When the token stops being accepted (Date.now() time). */
  expiresAt: number;
  /** The account's Cognito user ID; the broker only lets an account read its own topic. */
  userSub: string;
}

/**
 * A door event as Genie publishes it, e.g.
 * {"eventType":"state","serial":"…","door":1,"door_status":4,"device_status":1}.
 */
export interface RealtimeDoorEvent {
  eventType?: string;
  serial?: string;
  door?: number;
  door_status?: number;
  device_status?: number;
}

/**
 * Genie's real-time door feed: the AWS IoT MQTT broker the Aladdin Connect app listens to.
 *
 * The app gets a signed token from Genie's API, connects over a websocket using Genie's custom
 * authorizer, and subscribes to `mobile/users/<user sub>/devices/+`. Each device publishes there
 * when a door starts moving, stops, or a command finishes. This client only listens: it never
 * publishes, so it cannot operate a door.
 */
export class GenieRealtime {
  private static readonly ENDPOINT = 'a34bg0qq424mnz-ats.iot.us-east-2.amazonaws.com';
  private static readonly AUTHORIZER_NAME = 'cognito-mobile-authorizer';
  private static readonly TOKEN_KEY_NAME = 'X-TOKEN';
  private static readonly KEEP_ALIVE_S = 60;
  private static readonly CONNECT_TIMEOUT_MS = 15 * 1000;
  // Same reconnect delays as the Genie app.
  private static readonly MIN_RECONNECT_DELAY_MS = 1000;
  private static readonly MAX_RECONNECT_DELAY_MS = 128 * 1000;
  // A connection that lasts this long counts as healthy, which resets the reconnect delay.
  private static readonly STABLE_CONNECTION_MS = 20 * 1000;
  // Reconnect with a fresh token this long before the current one expires.
  private static readonly TOKEN_RENEW_MARGIN_MS = 10 * 60 * 1000;
  private static readonly MIN_TOKEN_RENEW_DELAY_MS = 60 * 1000;

  private client: MqttClient | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private renewTimer: NodeJS.Timeout | null = null;
  private failedAttempts = 0;
  private hasConnected = false;
  private stopped = false;

  constructor(
    private readonly log: Logger,
    private readonly getCredentials: () => Promise<RealtimeCredentials>,
    private readonly onEvent: (event: RealtimeDoorEvent) => void,
    /** Called after every (re)connection, so missed events can be caught up on with a poll. */
    private readonly onConnected: () => void,
    private readonly logMessages = false,
  ) {}

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.client?.end(true);
    this.client = null;
  }

  private async connect(): Promise<void> {
    this.clearTimers();
    let credentials: RealtimeCredentials;
    try {
      credentials = await this.getCredentials();
    } catch (error: unknown) {
      this.connectionFailed(`could not get a feed token (${GenieRealtime.describe(error)})`);
      return;
    }
    if (this.stopped) {
      return;
    }

    const query = new URLSearchParams({
      'x-amz-customauthorizer-name': GenieRealtime.AUTHORIZER_NAME,
      [GenieRealtime.TOKEN_KEY_NAME]: credentials.token,
      'x-amz-customauthorizer-signature': credentials.signature,
    });
    const options: IClientOptions = {
      protocolVersion: 5,
      clientId: `${credentials.userSub}-${randomUUID()}`,
      // AWS IoT reads custom-authorizer details from the MQTT username.
      username: `?${query.toString()}`,
      clean: true,
      keepalive: GenieRealtime.KEEP_ALIVE_S,
      connectTimeout: GenieRealtime.CONNECT_TIMEOUT_MS,
      // Reconnects are handled here, so each one can use a fresh token.
      reconnectPeriod: 0,
    };
    const topic = `mobile/users/${credentials.userSub}/devices/+`;
    const client = connect(`wss://${GenieRealtime.ENDPOINT}/mqtt`, options);
    this.client = client;
    let connectedAt = 0;

    client.on('connect', () => {
      connectedAt = Date.now();
      client.subscribe(topic, { qos: 0 }, (error, granted) => {
        if (error || granted?.some((g) => g.qos === 128)) {
          this.log.warn(
            '[Realtime] Genie refused the door event subscription (%s); using polling only',
            error ? error.message : 'not authorized',
          );
          this.stop();
          return;
        }
        if (!this.hasConnected) {
          this.log.info('[Realtime] Real-time door updates connected');
        } else if (this.failedAttempts > 0) {
          this.log.info('[Realtime] Real-time door updates reconnected');
        } else {
          this.log.debug('[Realtime] Reconnected with a renewed token');
        }
        this.hasConnected = true;
        this.onConnected();
      });
      this.scheduleTokenRenewal(credentials.expiresAt);
    });

    client.on('message', (_topic, payload) => {
      const text = payload.toString();
      if (this.logMessages) {
        this.log.debug('[Realtime] Event: %s', text);
      }
      let event: RealtimeDoorEvent;
      try {
        event = JSON.parse(text);
      } catch {
        this.log.debug('[Realtime] Ignoring a message that is not JSON: %s', text);
        return;
      }
      try {
        this.onEvent(event);
      } catch (error: unknown) {
        this.log.error('[Realtime] Failed to apply event: %s', GenieRealtime.describe(error));
      }
    });

    client.on('error', (error) => {
      this.log.debug('[Realtime] Connection error: %s', error.message);
    });

    client.on('close', () => {
      // Ignore a connection this client has already replaced or stopped.
      if (this.client !== client) {
        return;
      }
      this.client = null;
      client.removeAllListeners();
      client.on('error', () => undefined);
      if (this.stopped) {
        return;
      }
      if (connectedAt && Date.now() - connectedAt >= GenieRealtime.STABLE_CONNECTION_MS) {
        this.failedAttempts = 0;
      }
      this.connectionFailed('connection closed');
    });
  }

  private connectionFailed(reason: string): void {
    this.failedAttempts++;
    const delay = Math.min(
      GenieRealtime.MAX_RECONNECT_DELAY_MS,
      GenieRealtime.MIN_RECONNECT_DELAY_MS * 2 ** Math.min(this.failedAttempts - 1, 10),
    );
    // Warn once per outage; repeat attempts go to the debug log.
    this.log[this.failedAttempts === 1 ? 'warn' : 'debug'](
      '[Realtime] Real-time door updates %s (%s); retrying in %ds. Polling continues meanwhile.',
      this.hasConnected ? 'disconnected' : 'could not connect',
      reason,
      Math.round(delay / 1000),
    );
    this.clearTimers();
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }

  /** Swap to a fresh token before the broker drops the connection for an expired one. */
  private scheduleTokenRenewal(expiresAt: number): void {
    if (this.renewTimer) {
      clearTimeout(this.renewTimer);
    }
    const delay = Math.max(
      GenieRealtime.MIN_TOKEN_RENEW_DELAY_MS,
      expiresAt - Date.now() - GenieRealtime.TOKEN_RENEW_MARGIN_MS,
    );
    this.renewTimer = setTimeout(() => {
      this.renewTimer = null;
      const old = this.client;
      this.client = null;
      old?.removeAllListeners();
      old?.on('error', () => undefined);
      old?.end(true);
      void this.connect();
    }, delay);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.renewTimer) {
      clearTimeout(this.renewTimer);
      this.renewTimer = null;
    }
  }

  private static describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
