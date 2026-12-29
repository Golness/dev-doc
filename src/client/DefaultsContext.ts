import * as React from 'react';
import { clientDefaults, defaults } from '../shared/defaults';

export const DefaultsContext = React.createContext(clientDefaults(defaults));
