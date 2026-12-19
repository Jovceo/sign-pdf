import { SignPdfTool } from "@/components/sign-pdf-tool";

export default function Home() {
  return (
    <main className="mx-auto w-full max-w-4xl px-4 py-8 sm:px-6 sm:py-10">
      <h1 className="text-2xl font-semibold tracking-tight text-slate-950 sm:text-3xl">
        Sign a PDF in your browser
      </h1>
      <p className="mt-2 max-w-2xl text-base leading-7 text-slate-600">
        Draw or type a signature, place it on the page, download the signed file. The PDF is
        processed on your device and is not uploaded.
      </p>

      <div className="mt-6">
        <SignPdfTool />
      </div>

      <p className="mt-6 max-w-2xl text-sm leading-6 text-slate-500">
        This page is the demo of the open-source component in this repository. It loads no
        third-party scripts. A hosted copy, with instructions and tested limits, is at{" "}
        <a href="https://ainosignup.com/tools/sign-pdf" className="underline">
          ainosignup.com/tools/sign-pdf
        </a>
        .
      </p>
    </main>
  );
}
