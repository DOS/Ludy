// SPDX-License-Identifier: AGPL-3.0-only
import { createContext, useContext } from 'react';

export type FormPanelRequestClose = (afterClose?: () => void) => void;

export const FormPanelCloseContext = createContext<FormPanelRequestClose | null>(null);

// Allows secondary sections rendered inside FormPanel's `outside` slot to run the panel's dirty/busy close guard before navigating away.
export function useFormPanelRequestClose(): FormPanelRequestClose | null {
  return useContext(FormPanelCloseContext);
}
