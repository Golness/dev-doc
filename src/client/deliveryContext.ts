import * as React from 'react';
import type { DeliveryChange, DeliveryPage } from '../shared/delivery';
// A committed decision may start work in the Host after the initiating stage has unmounted.
export const DeliveryDiscovery = React.createContext<((workspaceId: string) => void) | undefined>(
  undefined,
);
export interface BatchSelection {
  revision: number;
  ids: string[];
  preview?: boolean;
}
export const DeliveryContext = React.createContext<
  | {
      page?: DeliveryPage;
      busy: boolean;
      batch?: BatchSelection;
      select: (batch?: BatchSelection) => void;
      commit: (change: DeliveryChange) => Promise<boolean>;
      reload: () => void;
    }
  | undefined
>(undefined);
