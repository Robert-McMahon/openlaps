// The sample feed: one WebSocket, re-opened whenever it drops.
//
// Binary frames are 64-bit floats in threes: channel index, capture time in
// epoch ms, value. The index refers to the channel list the server last
// acknowledged, which is why the list is only swapped on that acknowledgement.

import type { Store } from "./store";

export interface FeedStatus {
  connected: boolean;
  epoch_ms: number;
  server_ms: number;
  /** Batches received from the car on this connection, whatever they hold. */
  batches: number;
  dropped: number;
  error: string;
}

export class Feed {
  status: FeedStatus = { connected: false, epoch_ms: 0, server_ms: 0, batches: 0, dropped: 0, error: "" };
  private socket: WebSocket | null = null;
  private names: string[] = [];
  private nextRef = 1;
  private readonly waiting = new Map<number, (reply: { ok: boolean; error?: string }) => void>();

  constructor(private readonly store: Store) {
    store.onChannelsChanged = () => this.sendChannels();
    this.open();
  }

  private open(): void {
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${scheme}://${location.host}/ws`);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onopen = () => {
      this.status.connected = true;
      this.status.error = "";
      this.sendChannels();
      this.sendMode();
    };
    socket.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        this.store.ingest(new Float64Array(event.data), this.names);
        return;
      }
      const message = JSON.parse(event.data as string);
      if (message.type === "channels") this.names = message.channels;
      else if (message.type === "status") Object.assign(this.status, message);
      else if (message.type === "error") this.status.error = message.message;
      else if (message.type === "reply") {
        this.waiting.get(message.ref)?.(message);
        this.waiting.delete(message.ref);
      }
    };
    socket.onclose = () => {
      this.status.connected = false;
      this.socket = null;
      for (const answer of this.waiting.values()) answer({ ok: false, error: "the connection to the pit dropped" });
      this.waiting.clear();
      setTimeout(() => this.open(), 1000);
    };
  }

  private send(value: object): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(value));
  }

  /** Ask the server to do something and wait for its answer; rejects with the reason. */
  request(value: object): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.socket?.readyState !== WebSocket.OPEN) {
        reject(new Error("not connected to the pit"));
        return;
      }
      const ref = this.nextRef++;
      this.waiting.set(ref, (reply) => (reply.ok ? resolve() : reject(new Error(reply.error ?? "refused"))));
      this.send({ ...value, ref });
    });
  }

  private sendChannels(): void {
    this.send({ op: "channels", channels: this.store.activeChannels() });
  }

  /** Tell the server what the store's mode now is. */
  sendMode(): void {
    const store = this.store;
    if (store.kind !== "live") this.send({ op: "stop" });
    else if (store.mode === "live") this.send({ op: "live" });
    else if (store.mode === "replay") this.send({ op: "replay", from_ms: store.feedFrom(), rate: store.rate });
    else this.send({ op: "stop" });
  }
}
