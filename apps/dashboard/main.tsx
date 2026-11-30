import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import SupportReturn from './SupportReturn';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>{window.location.pathname === '/support' ? <SupportReturn /> : <App />}</StrictMode>,
);
