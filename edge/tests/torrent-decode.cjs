'use strict';

// Minimal test-only bencode decoder, retaining the exact encoded info dictionary.
module.exports = function decodeTorrent(bytes) {
    let offset = 0, infoBytes;
    function value(depth = 0) {
        if (depth > 32 || offset >= bytes.length) throw new Error('Invalid bencode');
        const token = bytes[offset++];
        if (token === 100 || token === 108) {
            const result = token === 100 ? {} : [];
            while (bytes[offset] !== 101) {
                if (token === 108) result.push(value(depth + 1));
                else {
                    const key = value(depth + 1).toString();
                    const start = offset;
                    result[key] = value(depth + 1);
                    if (!depth && key === 'info') infoBytes = bytes.subarray(start, offset);
                }
            }
            offset++;
            return result;
        }
        if (token === 105) {
            const end = bytes.indexOf(101, offset);
            if (end < offset) throw new Error('Invalid integer');
            const integer = Number(bytes.subarray(offset, end).toString());
            offset = end + 1;
            return integer;
        }
        const colon = bytes.indexOf(58, --offset);
        if (colon < offset) throw new Error('Invalid string');
        const length = Number(bytes.subarray(offset, colon).toString());
        if (!Number.isSafeInteger(length) || length < 0 || colon + 1 + length > bytes.length) throw new Error('Invalid string length');
        offset = colon + 1 + length;
        return bytes.subarray(colon + 1, offset);
    }
    const result = value();
    if (offset !== bytes.length || !infoBytes) throw new Error('Invalid torrent metainfo');
    return { ...result, infoBytes };
};
