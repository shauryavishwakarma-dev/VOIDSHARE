import type { ReactNode } from 'react';
import { Lock } from 'lucide-react';

interface LayoutProps {
  children: ReactNode;
  showNewTransfer?: boolean;
  onNavigateHome?: () => void;
}

export function Layout({ children, showNewTransfer, onNavigateHome }: LayoutProps) {
  return (
    <div className="min-h-screen bg-black text-white flex flex-col">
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
            <span className="hidden sm:inline-flex items-center gap-1.5 font-mono text-[11px] text-[#737373] tracking-wider">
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

      <main className="flex-1 flex items-center justify-center px-4 py-10">
        <div className="w-full max-w-2xl">{children}</div>
      </main>
    </div>
  );
}
