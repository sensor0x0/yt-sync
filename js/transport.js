import { joinRoom, selfId } from 'trystero/nostr';
import { APP_ID, ICE_SERVERS } from './config.js';

// WebRTC transport via Trystero/Nostr. Keep makeAction names <= 12 bytes.
export class RoomTransport {
  constructor(roomCode, { appId = APP_ID, iceServers = ICE_SERVERS } = {}) {
    this.roomCode = roomCode;
    this.selfId = selfId;
    this.listeners = new Map();
    this.peers = new Set();

    this.room = joinRoom(
      {
        appId,
        password: roomCode,
        rtcConfig: { iceServers }
      },
      roomCode
    );

    const [sendHello, onHello] = this.room.makeAction('hello');
    const [sendState, onState] = this.room.makeAction('state');
    const [sendTime, onTime] = this.room.makeAction('time');
    const [sendIntent, onIntent] = this.room.makeAction('intent');
    const [sendPing, onPing] = this.room.makeAction('ping');
    const [sendPong, onPong] = this.room.makeAction('pong');
    const [sendStat, onStat] = this.room.makeAction('stat');

    this._senders = {
      hello: sendHello,
      state: sendState,
      timeline: sendTime,
      intent: sendIntent,
      ping: sendPing,
      pong: sendPong,
      telemetry: sendStat
    };

    onHello((data, peerId) => this._emit('hello', data, peerId));
    onState((data, peerId) => this._emit('state', data, peerId));
    onTime((data, peerId) => this._emit('timeline', data, peerId));
    onIntent((data, peerId) => this._emit('intent', data, peerId));
    onPing((data, peerId) => this._emit('ping', data, peerId));
    onPong((data, peerId) => this._emit('pong', data, peerId));
    onStat((data, peerId) => this._emit('telemetry', data, peerId));

    this.room.onPeerJoin((peerId) => {
      this.peers.add(peerId);
      this._emit('peerJoin', peerId);
    });

    this.room.onPeerLeave((peerId) => {
      this.peers.delete(peerId);
      this._emit('peerLeave', peerId);
    });
  }

  on(event, callback) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event).add(callback);
    return () => {
      this.listeners.get(event)?.delete(callback);
    };
  }

  _emit(event, ...args) {
    const handlers = this.listeners.get(event);
    if (!handlers) return;
    for (const fn of handlers) {
      try {
        fn(...args);
      } catch (err) {
        console.error(`[transport:${event}] handler error`, err);
      }
    }
  }

  getPeerIds() {
    if (typeof this.room.getPeers === 'function') {
      const peerMap = this.room.getPeers();
      if (peerMap && typeof peerMap === 'object') {
        return Object.keys(peerMap);
      }
    }
    return [...this.peers];
  }

  sendHello(payload, targetPeers) {
    return this._senders.hello(payload, targetPeers);
  }

  sendState(payload, targetPeers) {
    return this._senders.state(payload, targetPeers);
  }

  sendTimeline(payload, targetPeers) {
    return this._senders.timeline(payload, targetPeers);
  }

  sendIntent(payload, targetPeers) {
    return this._senders.intent(payload, targetPeers);
  }

  sendPing(payload, targetPeers) {
    return this._senders.ping(payload, targetPeers);
  }

  sendPong(payload, targetPeers) {
    return this._senders.pong(payload, targetPeers);
  }

  sendTelemetry(payload, targetPeers) {
    return this._senders.telemetry(payload, targetPeers);
  }

  async leave() {
    this.listeners.clear();
    this.peers.clear();
    await this.room.leave();
  }
}
