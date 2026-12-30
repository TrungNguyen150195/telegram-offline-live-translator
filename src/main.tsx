import { render } from 'preact';
import { App } from './app/App';
import './app/styles.css';

// Show any boot crash directly on screen (otherwise only the console sees it).
window.addEventListener('error', (e) => {
  const el = document.createElement('pre');
  el.style.cssText = 'color:#f87171;padding:16px;white-space:pre-wrap;font-size:13px;';
  el.textContent = `BOOT ERROR\n${e.message}\n${e.filename ?? ''}:${e.lineno ?? ''}`;
  document.body.appendChild(el);
});

render(<App />, document.getElementById('app') as HTMLElement);
