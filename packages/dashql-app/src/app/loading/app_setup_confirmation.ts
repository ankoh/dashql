import * as React from 'react';

// The confirmation of the finished setup, a module of its own: the settings view in the navbar confirms the setup, and
// importing it from the app setup would pull the loader, the cloud and the workbook imports into the navbar, whose
// pages import the navbar again.

const SETUP_CONFIRMATION_CTX = React.createContext<(confirmed: boolean) => void>(() => { });

/// Confirm the finished setup, or take the confirmation back: an app that pauses after its setup shows the setup page
/// until the user confirms. The app loader provides it to the workbench.
export const AppSetupConfirmationProvider = SETUP_CONFIRMATION_CTX.Provider;
export const useAppSetupConfirmation = (): ((confirmed: boolean) => void) => React.useContext(SETUP_CONFIRMATION_CTX);
