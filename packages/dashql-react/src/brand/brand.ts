import * as React from 'react';

/// The logo of a brand, a symbol of an SVG
export interface BrandLogo {
    /// The id of the symbol
    symbol: string;
    /// The URL of the SVG with the symbol on the origin of the page, the atlas of this package if unset
    url?: string;
    /// The width of the logo relative to its height, 1 for a square mark
    aspectRatio: number;
    /// Does the logo spell out the name? The name is then not repeated next to it
    wordmark: boolean;
}

/// The brand that the components show: its logo, e.g. in the placeholder of a card, and its id. The colors of a brand
/// are tokens that a stylesheet of the host overrides, charts drawn on a canvas resolve them again when the id changes.
export interface Brand {
    id: string;
    logo: BrandLogo;
}

/// The brand of DashQL
export const DASHQL_BRAND: Brand = { id: 'dashql', logo: { symbol: 'dashql', aspectRatio: 1, wordmark: false } };

/// The brand of the host, DashQL unless the host provides its own
export const BrandContext = React.createContext<Brand>(DASHQL_BRAND);

/// The brand of the host
export function useBrand(): Brand {
    return React.useContext(BrandContext);
}
