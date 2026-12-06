import { Int128, Decimal128 } from './int128.js';

describe('Int128', () => {
    it("codec", () => {
        const test = (v: bigint) =>
            expect(Int128.decodeLE(Int128.encodeLE(v))).toEqual(v);
        test(BigInt(0));
        test(BigInt(1));
        test(BigInt(1) * BigInt(1000000));
        test(BigInt(1) * BigInt(1e18));
        test(BigInt(-1) * BigInt(1000000));
        test(BigInt(-1) * BigInt(1e18));
    });
});

describe('Decimal', () => {
    it.each<[bigint, number, string]>([
        [42n * 10n ** 18n, 18, '42'],
        [105n * 10n ** 17n, 18, '10.5'],
        // The zeros after the dot
        [105n, 2, '1.05'],
        [1n, 2, '0.01'],
        // The digits and the sign of negative values
        [-12345n, 2, '-123.45'],
        [-50n, 2, '-0.5'],
        [-200n, 2, '-2'],
        // Powers of ten that a double can't hold
        [10n ** 24n, 24, '1'],
        [1n, 38, `0.${'0'.repeat(37)}1`],
        [0n, 2, '0'],
        [-1200n, 0, '-1200'],
    ])('formats %s with the scale %s', (value, scale, text) => {
        expect(Decimal128.format(value, scale)).toEqual(text);
    });
});
