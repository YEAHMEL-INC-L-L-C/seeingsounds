import { useState } from 'react';
import App from './App.tsx';
import MasterPage from './master/MasterPage.tsx';

type Page = 'analyze' | 'master';

const TABS: { key: Page; label: string }[] = [
  { key: 'analyze', label: 'Analyze' },
  { key: 'master', label: 'Master' },
];

function initialPage(): Page {
  return window.location.hash === '#master' ? 'master' : 'analyze';
}

/** Top-level page switch: the analysis app and the mastering studio. */
export default function Shell() {
  const [page, setPage] = useState<Page>(initialPage);

  const go = (next: Page) => {
    setPage(next);
    window.history.replaceState(null, '', next === 'master' ? '#master' : '#');
  };

  return (
    <>
      <nav className="sticky top-0 z-10 flex gap-1 border-b border-[#2a261f] bg-[#0e0d0b]/95 px-4 py-2 backdrop-blur" aria-label="Pages">
        {TABS.map((t) => (
          <button
            type="button"
            key={t.key}
            onClick={() => go(t.key)}
            aria-current={page === t.key ? 'page' : undefined}
            className={`rounded-md px-4 py-1.5 text-sm font-semibold transition ${
              page === t.key
                ? t.key === 'master'
                  ? 'bg-[#ff2e97] text-[#12031f]'
                  : 'bg-[#e8a84c] text-[#0e0d0b]'
                : 'text-[#9c8f78] hover:text-[#f0e4cd]'
            }`}
          >
            {t.label}
          </button>
        ))}
      </nav>
      {page === 'master' ? <MasterPage /> : <App />}
    </>
  );
}
