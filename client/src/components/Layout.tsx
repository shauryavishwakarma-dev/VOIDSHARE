import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ExternalLink, HelpCircle, Lock, X } from 'lucide-react';

const GITHUB_REPO_URL =
  (import.meta.env.VITE_GITHUB_URL as string | undefined)?.trim() ||
  'https://github.com/shauryavishwakarma-dev/VOIDSHARE';

interface LayoutProps {
  children: ReactNode;
  showNewTransfer?: boolean;
  onNavigateHome?: () => void;
}

export function Layout({ children, showNewTransfer, onNavigateHome }: LayoutProps) {
  const [howItWorksOpen, setHowItWorksOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (howItWorksOpen) {
      wasOpenRef.current = true;
      const modalEl = modalRef.current;
      const focusableSelector =
        'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])';

      const focusables = modalEl
        ? Array.from(modalEl.querySelectorAll<HTMLElement>(focusableSelector))
        : [];
      focusables[0]?.focus();

      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          setHowItWorksOpen(false);
          return;
        }
        if (e.key === 'Tab' && focusables.length > 0) {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      };

      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false;
      triggerRef.current?.focus();
    }
  }, [howItWorksOpen]);

  return (
    <div className="min-h-screen bg-black text-white flex flex-col overflow-x-hidden">
      <header className="border-b border-[#262626] bg-[#0A0A0A]">
        <div className="max-w-2xl mx-auto px-5 h-14 flex items-center justify-between">
          <a
            href="/"
            onClick={(e) => {
              if (onNavigateHome) {
                e.preventDefault();
                onNavigateHome();
              }
            }}
            className="flex items-center gap-2.5 text-white hover:opacity-80 transition-opacity"
          >
            <span className="inline-flex h-6 w-6 items-center justify-center border border-[#262626] bg-black font-mono text-xs font-semibold">
              V
            </span>
            <span className="font-mono text-sm tracking-widest font-semibold">
              VOIDSHARE
            </span>
          </a>

          <div className="flex items-center gap-4">
            <span className="hidden sm:inline-flex items-center gap-1.5 font-mono text-[11px] text-[#A3A3A3] tracking-wider">
              <Lock className="w-3 h-3" />
              AES-256-GCM // ZERO-RAM
            </span>
            {showNewTransfer && (
              <a
                href="/"
                onClick={(e) => {
                  if (onNavigateHome) {
                    e.preventDefault();
                    onNavigateHome();
                  }
                }}
                className="font-mono text-xs px-3 py-1.5 border border-[#262626] bg-[#171717] hover:bg-white hover:text-black transition-colors"
              >
                NEW TRANSFER
              </a>
            )}
          </div>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center px-4 py-6">
        <div className="w-full max-w-2xl">{children}</div>
      </main>

      <footer className="border-t border-[#262626] bg-[#0A0A0A]">
        <div className="max-w-2xl mx-auto px-5 h-11 flex items-center justify-between font-mono text-[11px] text-[#A3A3A3]">
          <button
            ref={triggerRef}
            type="button"
            onClick={() => setHowItWorksOpen(true)}
            className="inline-flex items-center gap-1.5 hover:text-white transition-colors"
          >
            <HelpCircle className="w-3.5 h-3.5" />
            HOW IT WORKS
          </button>

          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 hover:text-white transition-colors"
          >
            SOURCE / GITHUB
            <ExternalLink className="w-3 h-3" />
          </a>
        </div>
      </footer>

      {howItWorksOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="how-it-works-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 px-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setHowItWorksOpen(false);
          }}
        >
          <div
            ref={modalRef}
            className="w-full max-w-lg border border-[#262626] bg-[#0A0A0A] divide-y divide-[#262626]"
          >
            <div className="px-5 py-4 flex items-center justify-between">
              <h2
                id="how-it-works-title"
                className="font-mono text-xs uppercase tracking-wider text-white"
              >
                HOW VOIDSHARE WORKS
              </h2>
              <button
                type="button"
                onClick={() => setHowItWorksOpen(false)}
                aria-label="Close modal"
                className="p-1 text-[#A3A3A3] hover:text-white transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs leading-relaxed text-[#A3A3A3]">
              <div className="space-y-1">
                <p className="font-mono text-[11px] uppercase tracking-wider text-white">
                  1. AES-256-GCM & URL-HASH KEYS
                </p>
                <p>
                  Every transfer generates a fresh 256-bit AES-GCM key in your browser. The key
                  is placed exclusively in the URL fragment (<code className="text-white">#k=...</code>),
                  which browsers never transmit to servers.
                </p>
              </div>

              <div className="space-y-1">
                <p className="font-mono text-[11px] uppercase tracking-wider text-white">
                  2. ZERO-RAM STREAMING
                </p>
                <p>
                  Files are read and encrypted in small chunks (32 KB for P2P, 64 KB for cloud)
                  and streamed directly to the receiver&apos;s hard drive via the File System Access
                  API without buffering the full file in memory.
                </p>
              </div>

              <div className="space-y-1">
                <p className="font-mono text-[11px] uppercase tracking-wider text-white">
                  3. LIVE P2P VS. CLOUD FALLBACK
                </p>
                <p>
                  Live P2P streams unlimited file sizes directly between peers while the sender
                  tab stays open. If you need to close your laptop or a strict NAT blocks P2P,
                  Cloud Fallback encrypts and stores files up to 1000 MB temporarily — permanently
                  erased immediately after download or after 24 hours.
                </p>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
