import * as React from 'react';
import { openVikingApi, type OpenVikingApi } from './openvikingApi';
export const OpenVikingContext = React.createContext<OpenVikingApi>(openVikingApi);
