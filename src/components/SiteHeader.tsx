import type { ReactNode } from "react";

type Page = "player" | "studio";

const PAGES: { id: Page; label: string }[] = [
  { id: "player", label: "Run player" },
  { id: "studio", label: "Music studio" },
];

/** One header for every page: brand, page nav, and a right-hand slot. */
export default function SiteHeader({
  current,
  onNavigate,
  children,
}: {
  current: Page;
  onNavigate: (page: Page) => void;
  children?: ReactNode;
}) {
  return (
    <header className="site-top">
      <div className="site-width site-top-inner">
        <div className="site-brand">
          <svg width="30" height="32" viewBox="0 0 30 32" aria-hidden="true">
            <path fill="currentColor" d="m13 2 6 0L8 29H2zm10 0h6L18 29h-6z" />
          </svg>
          RunTempo
        </div>
        <nav aria-label="Workspace" className="site-nav">
          {PAGES.map((page) =>
            page.id === current ? (
              <span key={page.id} aria-current="page">
                {page.label}
              </span>
            ) : (
              <button
                key={page.id}
                type="button"
                onClick={() => onNavigate(page.id)}
              >
                {page.label}
              </button>
            ),
          )}
        </nav>
        <div className="site-utilities">
          {children}
          <span className="site-local">
            <i />
            On-device audio
          </span>
        </div>
      </div>
    </header>
  );
}
