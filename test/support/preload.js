// Loaded into the real Homebridge, and into its child bridge, with NODE_OPTIONS=--import.
// Control D is the fake one, and nothing is announced on the network or reachable from it.
import dgram from 'node:dgram';
import net from 'node:net';

const { fetch } = globalThis;
globalThis.fetch = (url, init) => {
    if (!String(url).startsWith('https://api.controld.com/')) throw new Error(`Unexpected request: ${url}`);
    return fetch(String(url).replace('https://api.controld.com', process.env.CONTROLD_FAKE), init);
};

const socket = dgram.Socket.prototype;
const { bind } = socket;
socket.bind = function (...args) {
    return bind.call(this, { port: 0, address: this.type === 'udp6' ? '::1' : '127.0.0.1' }, args.find(a => typeof a === 'function'));
};
socket.send = (...args) => { const done = args.at(-1); if (typeof done === 'function') setImmediate(done, null, 0); };
for (const method of ['addMembership', 'dropMembership', 'setMulticastInterface']) socket[method] = () => {};

const { listen } = net.Server.prototype;
net.Server.prototype.listen = function (...args) {
    return listen.apply(this, args.map(a => ['0.0.0.0', '::'].includes(a) ? '127.0.0.1' : a));
};
