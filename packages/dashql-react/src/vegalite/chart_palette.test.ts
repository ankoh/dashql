import { describe, expect, it } from 'vitest';
import { LIGHT_CHART_COLORS } from '@akohn/dashql/platform/workbook/chart_config';

import COLORS_CSS from '../../styles/colors.css?raw';
import TOKENS_CSS from '../../styles/tokens.css?raw';
import DBCOM_CSS from '../../styles/flavors/dbcom.css?raw';

// The categorical colors of charts must stay apart where they touch: in stacks, bars and lines a series only meets the
// next one. The distance is the Euclidean distance in OKLab ×100 (ΔE), for color-blind readers of two colors as a
// simulation of their vision shows them.
const MIN_CVD_DELTA_E = 8;
const MIN_NORMAL_DELTA_E = 15;
const CHART_TOKENS = [1, 2, 3, 4, 5, 6, 7, 8].map(slot => `chart_color_${slot}`);

type Scheme = 'light' | 'dark';
type Rgb = [number, number, number];

// The custom properties that a stylesheet declares, without its comments
function declarations(css: string): [string, string][] {
    const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
    return [...text.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)].map(match => [match[1], match[2].trim()]);
}

// The arguments of a function call whose arguments start at `start`, and the index after its closing parenthesis
function callArguments(text: string, start: number): [string[], number] {
    const args: string[] = [];
    let depth = 0;
    let from = start;
    for (let i = start; i < text.length; ++i) {
        const c = text[i];
        if (c === '(') ++depth;
        else if (c === ')' && depth > 0) --depth;
        else if (c === ')' || (c === ',' && depth === 0)) {
            args.push(text.slice(from, i).trim());
            from = i + 1;
            if (c === ')') return [args, i + 1];
        }
    }
    throw new Error(`unclosed call in ${text}`);
}

// A value with its light-dark() picked for a scheme and its var() replaced by their values
function resolve(value: string, properties: Map<string, string>, scheme: Scheme): string {
    let text = value;
    for (let at = text.indexOf('light-dark('); at >= 0; at = text.indexOf('light-dark(')) {
        const [args, end] = callArguments(text, at + 'light-dark('.length);
        text = text.slice(0, at) + args[scheme === 'light' ? 0 : 1] + text.slice(end);
    }
    return text.replace(/var\(--([\w-]+)\)/g, (_, name: string) => {
        const property = properties.get(name);
        if (property == null) throw new Error(`missing property --${name}`);
        return resolve(property, properties, scheme);
    });
}

// A color as sRGB from 0 to 1: a hex color or an hsl() whose saturation may be a calc() of a product
function parseColor(color: string): Rgb {
    const hex = /^#([0-9a-f]{6})$/i.exec(color);
    if (hex != null) {
        const n = parseInt(hex[1], 16);
        return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    }
    const products = color.replace(/calc\(([\d.]+)%\s*\*\s*([\d.]+)\)/g, (_, a: string, b: string) => `${Number(a) * Number(b)}%`);
    const hsl = /^hsl\(([\d.]+),\s*([\d.]+)%,\s*([\d.]+)%\)$/.exec(products);
    if (hsl == null) throw new Error(`unknown color ${color}`);
    const [h, s, l] = [Number(hsl[1]), Number(hsl[2]) / 100, Number(hsl[3]) / 100];
    const a = s * Math.min(l, 1 - l);
    const channel = (n: number) => {
        const k = (n + h / 30) % 12;
        return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    };
    return [channel(0), channel(8), channel(4)];
}

function toHex(rgb: Rgb): string {
    return `#${rgb.map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join('')}`;
}

function toLinear(rgb: Rgb): Rgb {
    return rgb.map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4) as Rgb;
}

// Linear sRGB to OKLab (Björn Ottosson, 2020)
function toOklab([r, g, b]: Rgb): Rgb {
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
        0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    ];
}

// The simulation of dichromatic vision of Machado, Oliveira and Fernandes (2009) at severity 1.0, on linear sRGB
const CVD_SIMULATIONS: Record<string, Rgb[]> = {
    protanopia: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
    deuteranopia: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
    tritanopia: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.3039]],
};

function simulate(linear: Rgb, matrix: Rgb[] | null): Rgb {
    if (matrix == null) return linear;
    return matrix.map(row => Math.max(0, Math.min(1, row[0] * linear[0] + row[1] * linear[1] + row[2] * linear[2]))) as Rgb;
}

function deltaE(a: Rgb, b: Rgb, matrix: Rgb[] | null = null): number {
    const [p, q] = [a, b].map(color => toOklab(simulate(toLinear(color), matrix)));
    return 100 * Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

// The resolved properties of the theme, with the overrides of a flavor
function themeProperties(flavor: string | null): Map<string, string> {
    return new Map([...declarations(COLORS_CSS), ...declarations(TOKENS_CSS), ...declarations(flavor ?? '')]);
}

function chartColors(properties: Map<string, string>, scheme: Scheme, tokens: readonly string[] = CHART_TOKENS): Rgb[] {
    return tokens.map(token => parseColor(resolve(`var(--${token})`, properties, scheme)));
}

const SEQUENTIAL_TOKENS = [1, 2, 3, 4, 5, 6, 7].map(step => `chart_sequential_${step}`);
const DIVERGING_TOKENS = [1, 2, 3, 4, 5, 6, 7].map(step => `chart_diverging_${step}`);
/// The least step of lightness between neighbors of a ramp, OKLab L
const MIN_RAMP_STEP = 0.03;
/// The most chroma of a gray, OKLab
const MAX_GRAY_CHROMA = 0.03;
/// The widest spread of the hues of a ramp, degrees
const MAX_RAMP_HUE_SPREAD = 25;

// Lightness, chroma and hue in degrees of OKLab
function toOklch(rgb: Rgb): [number, number, number] {
    const [l, a, b] = toOklab(toLinear(rgb));
    return [l, Math.hypot(a, b), (Math.atan2(b, a) * 180 / Math.PI + 360) % 360];
}

// The problems of a ramp whose lightness runs one way: darker towards its end on the light card, lighter on the dark
// one, so more stands out from the card
function rampProblems(name: string, colors: Rgb[], scheme: Scheme): string[] {
    const problems: string[] = [];
    const lightness = colors.map(color => toOklch(color)[0]);
    for (let i = 0; i + 1 < colors.length; ++i) {
        const step = scheme === 'light' ? lightness[i] - lightness[i + 1] : lightness[i + 1] - lightness[i];
        if (step < MIN_RAMP_STEP) problems.push(`${name} ${i + 1} ${toHex(colors[i])} to ${i + 2} ${toHex(colors[i + 1])}: lightness step ${step.toFixed(3)}`);
    }
    const hues = colors.map(toOklch).filter(([, chroma]) => chroma > MAX_GRAY_CHROMA).map(([, , hue]) => hue);
    const spread = Math.max(...hues) - Math.min(...hues);
    if (spread > MAX_RAMP_HUE_SPREAD) problems.push(`${name}: hues spread over ${spread.toFixed(0)}°`);
    return problems;
}

describe('chart palette', () => {
    it('takes the light colors of the theme for charts outside of the app styles', () => {
        const light = chartColors(themeProperties(null), 'light').map(toHex);
        expect(LIGHT_CHART_COLORS.categorical).toEqual(light);
        expect(LIGHT_CHART_COLORS.primary).toEqual(light[0]);
        expect(LIGHT_CHART_COLORS.surface).toEqual(toHex(parseColor(resolve('var(--color_bg_card)', themeProperties(null), 'light'))));
        // The gray of the series that a chart doesn't emphasize and of the history of a KPI card, the ramps
        const properties = themeProperties(null);
        expect(LIGHT_CHART_COLORS.muted).toEqual(toHex(parseColor(resolve('var(--chart_muted)', properties, 'light'))));
        expect(LIGHT_CHART_COLORS.sequential).toEqual(chartColors(properties, 'light', SEQUENTIAL_TOKENS).map(toHex));
        expect(LIGHT_CHART_COLORS.diverging).toEqual(chartColors(properties, 'light', DIVERGING_TOKENS).map(toHex));
    });

    for (const [flavor, css] of [['base', null], ['dbcom', DBCOM_CSS]] as const) {
        for (const scheme of ['light', 'dark'] as const) {
            it(`keeps adjacent colors apart in the ${scheme} scheme of the ${flavor} theme`, () => {
                const properties = themeProperties(css);
                const colors = chartColors(properties, scheme);
                const surface = parseColor(resolve('var(--color_bg_card)', properties, scheme));
                const failures: string[] = [];
                for (let i = 0; i < colors.length; ++i) {
                    const name = `${CHART_TOKENS[i]} ${toHex(colors[i])}`;
                    // The marks stand out from the card they are drawn on
                    const onSurface = deltaE(colors[i], surface);
                    if (onSurface < MIN_NORMAL_DELTA_E) failures.push(`${name} on the card ${toHex(surface)}: ΔE ${onSurface.toFixed(1)}`);
                    if (i + 1 === colors.length) continue;
                    const next = `${CHART_TOKENS[i + 1]} ${toHex(colors[i + 1])}`;
                    const normal = deltaE(colors[i], colors[i + 1]);
                    if (normal < MIN_NORMAL_DELTA_E) failures.push(`${name} and ${next}: ΔE ${normal.toFixed(1)}`);
                    for (const [vision, matrix] of Object.entries(CVD_SIMULATIONS)) {
                        const cvd = deltaE(colors[i], colors[i + 1], matrix);
                        if (cvd < MIN_CVD_DELTA_E) failures.push(`${name} and ${next} in ${vision}: ΔE ${cvd.toFixed(1)}`);
                    }
                }
                expect(failures).toEqual([]);
            });
        }
    }

    for (const [flavor, css] of [['base', null], ['dbcom', DBCOM_CSS]] as const) {
        for (const scheme of ['light', 'dark'] as const) {
            it(`gives every job of a color one ramp in the ${scheme} scheme of the ${flavor} theme`, () => {
                const properties = themeProperties(css);
                const color = (token: string) => parseColor(resolve(`var(--${token})`, properties, scheme));
                const surface = color('color_bg_card');
                const problems: string[] = [];
                // An amount: one hue, more stands out from the card
                problems.push(...rampProblems('sequential', chartColors(properties, scheme, SEQUENTIAL_TOKENS), scheme));
                // The side of a midpoint: two arms of one hue each towards a gray middle, their ends apart also for
                // color-blind readers
                const diverging = chartColors(properties, scheme, DIVERGING_TOKENS);
                const middle = diverging.length >> 1;
                if (toOklch(diverging[middle])[1] > MAX_GRAY_CHROMA) problems.push(`the middle of the diverging ramp ${toHex(diverging[middle])} is no gray`);
                problems.push(...rampProblems('the low arm', diverging.slice(0, middle + 1).reverse(), scheme));
                problems.push(...rampProblems('the high arm', diverging.slice(middle), scheme));
                const [low, high] = [diverging[0], diverging[diverging.length - 1]];
                for (const [vision, matrix] of Object.entries(CVD_SIMULATIONS)) {
                    const cvd = deltaE(low, high, matrix);
                    if (cvd < MIN_NORMAL_DELTA_E) problems.push(`the ends of the diverging ramp in ${vision}: ΔE ${cvd.toFixed(1)}`);
                }
                // The rest: a gray that stands out from the card and from the accent
                const muted = color('chart_muted');
                if (toOklch(muted)[1] > MAX_GRAY_CHROMA) problems.push(`the muted color ${toHex(muted)} is no gray`);
                if (deltaE(muted, surface) < MIN_NORMAL_DELTA_E) problems.push(`the muted color ${toHex(muted)} on the card: ΔE ${deltaE(muted, surface).toFixed(1)}`);
                const accent = color('chart_accent');
                if (deltaE(muted, accent) < MIN_NORMAL_DELTA_E) problems.push(`the muted color ${toHex(muted)} and the accent ${toHex(accent)}: ΔE ${deltaE(muted, accent).toFixed(1)}`);
                // One problem per line, the report of a browser test shows the text
                expect(problems.join('\n')).toBe('');
            });
        }
    }

    it('measures distances in OKLab, with the simulations of color-blind vision', () => {
        // White and black are 100 apart in OKLab, and no simulation moves the greys
        const white: Rgb = [1, 1, 1];
        const black: Rgb = [0, 0, 0];
        expect(deltaE(white, black)).toBeCloseTo(100, 1);
        for (const matrix of Object.values(CVD_SIMULATIONS)) expect(deltaE(white, black, matrix)).toBeCloseTo(100, 0);
        // Protanopia and deuteranopia fold red and green together, tritanopia keeps them apart
        const red: Rgb = [1, 0, 0];
        const green: Rgb = [0, 0.5, 0];
        expect(deltaE(red, green, CVD_SIMULATIONS.protanopia)).toBeLessThan(deltaE(red, green) / 2);
        expect(deltaE(red, green, CVD_SIMULATIONS.deuteranopia)).toBeLessThan(deltaE(red, green) / 2);
        expect(deltaE(red, green, CVD_SIMULATIONS.tritanopia)).toBeGreaterThan(deltaE(red, green) / 2);
    });
});
