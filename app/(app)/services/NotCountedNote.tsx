import type { AWSService } from '@/lib/services/aws-services.service'
import { notCountedNote } from '@/lib/plan/plan-count-copy'

/**
 * Multi-region PR-6 (D4, D7, FD-2; N-4): the note for the server's not_counted_reason, under the Issue
 * of an All resources row and in the row details panel (locked render.tsx withRowNotes). Nothing
 * without a reason; one reason per row (D9), so never beside "from an earlier scan".
 */
export function NotCountedNote({ row }: { row: AWSService }) {
  const note = notCountedNote(row.not_counted_reason)
  if (!note) return null
  return <span data-testid={`not-counted-${row.not_counted_reason}`} className="block text-meta text-slate-600">{note}</span>
}
