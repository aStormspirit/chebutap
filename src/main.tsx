import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { TonConnectUIProvider } from '@tonconnect/ui-react';
import App from './App';
import { prepareCloudSave } from './lib/cloudSave';
import './index.css';

// A phone wallet cannot open a localhost manifest, so a local run can point to the deployed one.
const manifestUrl =
  (import.meta.env.VITE_TONCONNECT_MANIFEST_URL as string | undefined)?.trim() ||
  `${window.location.origin}/tonconnect-manifest.json`;

// The cloud save (if it should win) is written to localStorage before the stores read it.
void prepareCloudSave().finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <TonConnectUIProvider manifestUrl={manifestUrl} language="ru">
        <App />
      </TonConnectUIProvider>
    </StrictMode>,
  );
});
