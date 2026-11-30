export class RemoteLink {
  constructor() {
    this.client = null;
    this.roomCode = '';
    this.deviceId = 'wt_' + Math.random().toString(36).substring(2, 8);
    this.connected = false;
    this.onMessage = null;
    this.onStatusChange = null;
  }

  connect(roomCode, onStatusChange, onMessage) {
    const cleanCode = (roomCode || '').trim().toUpperCase();
    if (!cleanCode) return;

    if (typeof window.mqtt === 'undefined') {
      if (onStatusChange) onStatusChange('error', 'Brak biblioteki MQTT (sprawdź internet/AdBlock)');
      return;
    }

    this.roomCode = cleanCode;
    this.onStatusChange = onStatusChange;
    this.onMessage = onMessage;

    if (this.client) {
      this.client.end(true);
    }

    if (this.onStatusChange) this.onStatusChange('connecting', cleanCode);

    const topic = `whooptimer_fpv_v2/room_${cleanCode}`;
    const client = window.mqtt.connect('wss://broker.emqx.io:8084/mqtt', {
      clientId: this.deviceId + '_' + Math.floor(Math.random() * 1000),
      clean: true,
      connectTimeout: 6000
    });

    this.client = client;

    client.on('connect', () => {
      this.connected = true;
      client.subscribe(topic);
      if (this.onStatusChange) this.onStatusChange('connected', cleanCode);
    });

    client.on('close', () => {
      this.connected = false;
      if (this.onStatusChange) this.onStatusChange('disconnected', cleanCode);
    });

    client.on('error', () => {
      this.connected = false;
      if (this.onStatusChange) this.onStatusChange('error', cleanCode);
    });

    client.on('message', (_topic, payload) => {
      try {
        const msg = JSON.parse(payload.toString());
        if (msg.senderId === this.deviceId) return;
        if (this.onMessage) this.onMessage(msg);
      } catch (e) {}
    });
  }

  send(payload) {
    if (!this.client || !this.connected || !this.roomCode) return;
    const topic = `whooptimer_fpv_v2/room_${this.roomCode}`;
    this.client.publish(topic, JSON.stringify({ ...payload, senderId: this.deviceId, ts: Date.now() }));
  }
}
