import { createConnection } from 'node:net';
export const OUTPUT_LIMIT = 64 * 1024;
const MAX_RPC_LINE = 1024 * 1024;
function isRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function rpcError(value) {
    if (isRecord(value) && typeof value.message === 'string')
        return new Error(value.message);
    return new Error('Termore bridge request failed');
}
export function bridgeRequest(socketPath, timeoutMs, method, params, signal) {
    return new Promise((resolve, reject) => {
        const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const client = createConnection(socketPath);
        let buffer = '';
        let settled = false;
        let timeout;
        const finish = (callback) => {
            if (settled)
                return;
            settled = true;
            if (timeout)
                clearTimeout(timeout);
            signal.removeEventListener('abort', abort);
            client.destroy();
            callback();
        };
        const abort = () => finish(() => reject(new Error('Termore bridge request aborted')));
        if (signal.aborted) {
            abort();
            return;
        }
        timeout = setTimeout(() => {
            finish(() => reject(new Error('Termore bridge request timed out')));
        }, timeoutMs);
        signal.addEventListener('abort', abort, { once: true });
        client.setEncoding('utf8');
        client.on('connect', () => {
            client.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
        });
        client.on('data', (chunk) => {
            buffer += chunk.toString();
            if (buffer.length > MAX_RPC_LINE && !buffer.includes('\n')) {
                finish(() => reject(new Error('Termore bridge response is too large')));
                return;
            }
            let newline = buffer.indexOf('\n');
            while (newline >= 0) {
                const line = buffer.slice(0, newline).trim();
                buffer = buffer.slice(newline + 1);
                if (line) {
                    let response;
                    try {
                        response = JSON.parse(line);
                    }
                    catch (error) {
                        finish(() => reject(error));
                        return;
                    }
                    if (response.id === requestId) {
                        if (response.error !== undefined)
                            finish(() => reject(rpcError(response.error)));
                        else
                            finish(() => resolve(response.result));
                        return;
                    }
                }
                newline = buffer.indexOf('\n');
            }
        });
        client.on('error', (error) => finish(() => reject(error)));
        client.on('close', () => finish(() => reject(new Error('Termore bridge closed the connection'))));
    });
}
//# sourceMappingURL=termore-bridge.js.map