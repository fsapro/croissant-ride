// Shared Web Bluetooth plumbing: pick or reuse a device, subscribe, auto-reconnect on drop.

// ?debug — log raw packets and control-point writes, expose GATT servers as window.gatt for console poking
export const DEBUG = new URLSearchParams(location.search).has('debug');
export const hex =(v: DataView) => [...new Uint8Array(v.buffer)].map((b) => b.toString(16).padStart(2, '0')).join(' ');

// Zwift controllers' own service: the 128-bit one, and the 16-bit one newer Ride firmware moved to
export const ZWIFT_SERVICES: BluetoothServiceUUID[] = ['00000001-19ca-4651-86e5-fa29dcdd09d1', 0xfc82];

// Full 128-bit UUIDs everywhere: Bluefy (iOS) doesn't take 16-bit numbers or names like 'heart_rate'
const NAMES: Record<string, number> = {
  heart_rate: 0x180d, heart_rate_measurement: 0x2a37, cycling_power: 0x1818, cycling_power_measurement: 0x2a63,
  cycling_speed_and_cadence: 0x1816, csc_measurement: 0x2a5b,
};
export const uuid = (u: BluetoothServiceUUID | BluetoothCharacteristicUUID): string => {
  const n = typeof u === 'number' ? u : NAMES[u];
  return n === undefined ? String(u).toLowerCase() : `0000${n.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;
};

export type Status = 'idle' | 'connecting' | 'connected' | 'lost';

export interface Sensor {
  role: string; // key the chosen device is remembered under (localStorage `ble-devices`)
  name: string;
  status: Status;
  onStatus?: (s: Status) => void;
}

export async function connectSensor(
  sensor: Sensor,
  service: BluetoothServiceUUID | BluetoothServiceUUID[] | BluetoothLEScanFilter[], // picker lists devices with any of these services (or matching these filters)
  setup: (server: BluetoothRemoteGATTServer) => Promise<void>,
  device?: BluetoothDevice,
): Promise<BluetoothDevice> {
  const set = (s: Status) => { sensor.status = s; sensor.onStatus?.(s); };
  device ??= await navigator.bluetooth.requestDevice({
    filters: [service].flat().map((s) => (typeof s === 'object' ? s : { services: [uuid(s)] })),
    optionalServices: [0x1826, 'cycling_power', 'cycling_speed_and_cadence', 'heart_rate', ...ZWIFT_SERVICES].map(uuid),
  });
  const dev = device;
  sensor.name = dev.name ?? 'device';
  let ever = false; // only a device that once worked is reconnected
  const open = async () => {
    set('connecting');
    const server = await dev.gatt!.connect();
    if (DEBUG) ((window as any).gatt ??= {})[sensor.name] = server;
    await setup(server);
    set('connected');
    ever = true;
    remember(sensor.role, dev.id);
  };
  dev.addEventListener('gattserverdisconnected', async () => {
    if (!ever) return;
    set('lost');
    for (let i = 0; i < 30 && !dev.gatt!.connected; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      try { await open(); } catch { /* keep retrying */ }
    }
  });
  try {
    // Chrome on Android often fails the first GATT operations after pairing: try once more on a fresh connection
    await open().catch(async () => { dev.gatt!.disconnect(); await new Promise((r) => setTimeout(r, 1000)); await open(); });
  } catch (e) { if (!ever) set('idle'); throw e; }
  return dev;
}

// Role → id of the device the rider chose for it, so a reload can tell which sensor is which (no guessing by service).
const STORE = 'ble-devices';
const remembered = (): Record<string, string> => { try { return JSON.parse(localStorage.getItem(STORE) ?? '{}'); } catch { return {}; } };
const remember = (role: string, id: string) => {
  try { localStorage.setItem(STORE, JSON.stringify({ ...remembered(), [role]: id })); } catch {}
};

// Reconnect the devices granted on a previous visit (Chrome's getDevices; desktop Chrome may need
// chrome://flags/#enable-web-bluetooth-new-permissions-backend). Each one waits until it is advertising, then goes
// through the usual connect path. Does nothing without getDevices.
export async function reconnectRemembered(roles: { sensor: Sensor; connect: (d: BluetoothDevice) => Promise<unknown> }[]) {
  if (!navigator.bluetooth?.getDevices) return;
  let devs: BluetoothDevice[];
  try { devs = await navigator.bluetooth.getDevices(); } catch { return; }
  const ids = remembered();
  for (const { sensor, connect } of roles) {
    const dev = devs.find((d) => d.id === ids[sensor.role]);
    if (!dev) continue;
    (async () => {
      sensor.name = dev.name ?? 'device';
      if (dev.watchAdvertisements) {
        sensor.status = 'connecting'; sensor.onStatus?.('connecting');
        await new Promise<void>((done) => {
          const stop = new AbortController();
          dev.addEventListener('advertisementreceived', () => { stop.abort(); done(); }, { once: true });
          dev.watchAdvertisements({ signal: stop.signal }).catch(done);
        });
      }
      if (sensor.status === 'connected') return; // the rider paired it by hand meanwhile
      await connect(dev);
    })().catch(() => { if (sensor.status !== 'connected') { sensor.status = 'idle'; sensor.onStatus?.('idle'); } });
  }
}

export async function subscribe(
  server: BluetoothRemoteGATTServer,
  service: BluetoothServiceUUID,
  char: BluetoothCharacteristicUUID,
  onData: (v: DataView) => void,
) {
  const c = await (await server.getPrimaryService(uuid(service))).getCharacteristic(uuid(char));
  let n = 0;
  c.addEventListener('characteristicvaluechanged', () => {
    if (DEBUG && n++ % 20 < 2) console.info('ble', String(char), hex(c.value!));
    onData(c.value!);
  });
  await c.startNotifications();
  return c;
}
