import React, { Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { detectAppTarget } from './lib/envConfig.js';
import './index.css';

// Install defensive guard against browser extension injection errors (MetaMask inpage.js)
if (typeof window !== 'undefined') {
  const isExtensionError = (err: any) => {
    const text = `${err?.message || ''} ${err?.stack || ''} ${String(err || '')}`;
    return (
      text.includes('Failed to connect to MetaMask') ||
      text.includes('chrome-extension://') ||
      text.includes('moz-extension://') ||
      text.includes('inpage.js')
    );
  };

  window.addEventListener('unhandledrejection', (event) => {
    if (isExtensionError(event.reason)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);

  window.addEventListener('error', (event) => {
    if (isExtensionError(event.error)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
}

const LandingApp = lazy(() => import('./apps/landing/LandingApp.js'));
const ExchangeApp = lazy(() => import('./apps/exchange/ExchangeApp.js'));
const ConsoleApp = lazy(() => import('./apps/console/ConsoleApp.js'));

const target = detectAppTarget();

function RootDispatcher() {
  const ActiveApp =
    target === 'landing'
      ? LandingApp
      : target === 'console'
      ? ConsoleApp
      : ExchangeApp;

  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-[#090D12] text-[#A1AFB8] flex items-center justify-center text-xs font-mono">
          Initializing DIMONEX...
        </div>
      }
    >
      <ActiveApp />
    </Suspense>
  );
}

createRoot(document.getElementById('root')!).render(<RootDispatcher />);
