import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Sign PDF in your browser",
  description:
    "Draw or type a signature, place it on the page, download the signed file. The PDF is processed on your device and is not uploaded.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
