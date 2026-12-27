import * as React from 'react';
import symbols from '@akohn/dashql-svg-symbols';

/// The square logo of DashQL, next to its name or in place of it
export const DashQLLogo = (props: { size: number }): React.ReactElement => (
    <svg width={`${props.size}px`} height={`${props.size}px`} aria-hidden="true">
        <use xlinkHref={`${symbols}#dashql`} />
    </svg>
);
