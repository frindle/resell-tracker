export default function BudgetShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="max-w-4xl mx-auto px-4 py-4 space-y-4">
      <h1 className="text-xl font-semibold text-white">Budget</h1>
      {children}
    </div>
  );
}
