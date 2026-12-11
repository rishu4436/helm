import './globals.css'
import type { Metadata } from 'next'

export const metadata: Metadata = { title: 'HELM | Crypto charts for Even G2', description: 'Ask for a crypto chart, mark a level, and follow up on your Even G2 or in the browser.' }

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen">{children}</body>
    </html>
  )
}
