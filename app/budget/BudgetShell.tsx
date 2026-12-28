export default function BudgetShell({ side, children }: { side?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-6xl space-y-5 pb-20 scheme-dark">
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4">
        <h1 className="text-2xl font-semibold tracking-tight text-white">Budget</h1>
        {side}
      </div>
      {children}
    </div>
  );
}
