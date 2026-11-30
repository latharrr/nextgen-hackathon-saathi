// Placeholder. Wired to audit_log in a later phase (needs auth + RLS read policies first).
export default function Log() {
  return (
    <table>
      <thead>
        <tr><th>Time</th><th>Tool</th><th>Result</th></tr>
      </thead>
      <tbody>
        <tr><td colSpan={3}>MOCK: nothing to show yet</td></tr>
      </tbody>
    </table>
  );
}
