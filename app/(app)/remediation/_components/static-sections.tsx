import type { ReactNode } from 'react'
import { CARD, Code, EYEBROW } from './ui'

/** Fixed text, word for word from the locked mock's Main and Phone boards. */

const CAN_DO: Array<{ fix: string; risk: string; undo: string; how: string }> = [
  { fix: 'Stop an idle EC2 instance', risk: 'Judged per instance', undo: 'Start it again in the AWS console', how: 'DevControl applies it after approval' },
  { fix: 'Delete an unattached EBS volume', risk: 'Medium', undo: 'Only from a snapshot you take first', how: 'You apply it yourself' },
  { fix: 'Delete an old EBS snapshot', risk: 'Medium', undo: "Can't be undone", how: 'You apply it yourself' },
  { fix: 'Release an unused Elastic IP', risk: 'Low', undo: "Can't be undone", how: 'You apply it yourself' },
  { fix: 'Every other recommendation', risk: 'Varies', undo: 'Varies', how: 'You apply it yourself' },
]
const VARIES = '#64748B'

export function WhatDevControlCanDo({ phone }: { phone: boolean }) {
  if (phone) {
    return (
      <section style={{ ...CARD, overflow: 'hidden' }}>
        <div style={{ padding: '14px 16px', borderBottom: '1px solid #F1F5F9' }}>
          <h2 style={{ margin: '0 0 4px', fontSize: 16, fontWeight: 600 }}>What DevControl can do</h2>
          <p style={{ margin: 0, fontSize: 13, color: '#64748B' }}>One action, only after approval</p>
        </div>
        <PhoneRow title="Stop an idle EC2 instance" note="Risk judged per instance · undo: start it in the AWS console" how="Applies after approval" color="#047857" divider />
        <PhoneRow title="Every other fix" note="Volumes, snapshots, Elastic IPs and more" how="You apply it yourself" color="#475569" />
      </section>
    )
  }
  const head = (label: string, padding: string) => <th scope="col" style={{ padding, fontWeight: 600 }}>{label}</th>
  return (
    <section style={{ ...CARD, overflow: 'hidden' }}>
      <div style={{ padding: '16px 20px', borderBottom: '1px solid #F1F5F9' }}>
        <h2 style={{ margin: '0 0 2px', fontSize: 15, fontWeight: 600 }}>What DevControl can do</h2>
        <p style={{ margin: 0, fontSize: 12, color: '#64748B' }}>One action, only on an instance a finding points to, only after a person approves it.</p>
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, minWidth: 760 }}>
          <thead>
            <tr style={{ background: '#F8FAFC', color: '#64748B', fontSize: 12, textAlign: 'left' }}>
              {head('Fix', '10px 20px')}{head('Risk', '10px 12px')}{head('Undo', '10px 12px')}{head('How', '10px 20px')}
            </tr>
          </thead>
          <tbody>
            {CAN_DO.map(({ fix, risk, undo, how }, i) => (
              <tr key={fix} style={{ borderTop: '1px solid #F1F5F9' }}>
                <td style={{ padding: '12px 20px', fontWeight: 500 }}>{fix}</td>
                <td style={{ padding: 12, color: risk === 'Varies' ? VARIES : undefined }}>{risk}</td>
                <td style={{ padding: 12, color: undo === 'Varies' ? VARIES : undo === "Can't be undone" ? '#B45309' : '#475569' }}>{undo}</td>
                <td style={{ padding: '12px 20px', color: i === 0 ? '#047857' : '#475569', fontWeight: i === 0 ? 500 : undefined }}>{how}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function PhoneRow({ title, note, how, color, divider }: { title: string; note: string; how: string; color: string; divider?: boolean }) {
  return (
    <div style={{ padding: '12px 16px', borderBottom: divider ? '1px solid #F1F5F9' : undefined, display: 'flex', justifyContent: 'space-between', gap: 10 }}>
      <div>
        <p style={{ margin: 0, fontSize: 14, fontWeight: 500 }}>{title}</p>
        <p style={{ margin: '2px 0 0', fontSize: 13, color: '#64748B' }}>{note}</p>
      </div>
      <span style={{ fontSize: 13, color, textAlign: 'right' }}>{how}</span>
    </div>
  )
}

const RULES: ReactNode[] = [
  "Nothing is applied without a person approving that exact fix. An approval expires after 24 hours if it isn't applied.",
  "Right before stopping, DevControl checks again: still running, not restarted, resized or given a new root disk, not busier, risk not higher, not behind a load balancer or in Auto Scaling or EKS, not Spot. If anything changed, it doesn't stop.",
  <>Instances tagged <Code>devcontrol:protect</Code> (any value), or whose tags can&apos;t be read, are never changed.</>,
  "Fixes run through a separate role you add. It can snapshot, tag that snapshot and stop; it can't start, delete or change anything else. Your connection stays read-only.",
  `"Stopped by DevControl" means AWS accepted the stop and reports the instance as stopped. It doesn't mean the saving has appeared on your bill. If DevControl can't confirm it, it says so.`,
  "A snapshot of the root disk comes first. If it isn't finished within 6 hours, nothing is stopped. DevControl never deletes a snapshot.",
  'Risk is judged per instance: an instance tagged production, with no owner, with no environment tag, or with an auto-assigned public IP is never shown as Low risk (a team tag counts as an owner). Instances with instance-store disks are refused, never stopped.',
  "Every step is recorded with who did it and when. One attempt per approval: if a fix doesn't stop the instance, approve it again to retry. Pause remediation stops DevControl applying anything until an owner resumes; a stop already sent to AWS can't be called back.",
]

const PHONE_RULES = [
  'Nothing is applied without approval of that exact fix; approvals expire after 24 hours.',
  "Checks run again right before the stop; if the instance changed, it isn't stopped.",
  'A root-disk snapshot comes first; DevControl never deletes it.',
  "Instances tagged devcontrol:protect (any value), or whose tags can't be read, are never changed.",
  "Fixes run through a separate role that can't start, delete or change anything but the stop and its snapshot; your connection stays read-only.",
  `"Stopped by DevControl" means AWS accepted the stop and reports it stopped, not that the saving is on your bill. If it can't confirm, it says so.`,
  'Risk is judged per instance: production, no owner, no environment tag or an auto-assigned public IP is never Low risk; instance-store instances are refused.',
  'Every step is recorded.',
]

export function SafetyRules({ phone }: { phone: boolean }) {
  if (phone) {
    return (
      <section style={{ ...CARD, padding: '14px 16px' }}>
        <p style={{ ...EYEBROW, margin: '0 0 8px', fontSize: 12 }}>Safety rules</p>
        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 14, color: '#334155', lineHeight: 1.65, listStyle: 'disc' }}>
          {PHONE_RULES.map((rule) => <li key={rule}>{rule}</li>)}
        </ul>
      </section>
    )
  }
  return (
    <section style={{ ...CARD, padding: '18px 24px' }}>
      <p style={{ ...EYEBROW, margin: '0 0 12px' }}>Safety rules</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px 28px' }}>
        {RULES.map((rule, i) => <p key={i} style={{ margin: 0, fontSize: 13, color: '#334155', lineHeight: 1.55 }}>• {rule}</p>)}
      </div>
    </section>
  )
}

export function HowItWorks() {
  const steps = ['Recommend', 'Review', 'Approve', 'Apply', 'Confirm stopped']
  return (
    <section aria-label="How it works" style={{ ...CARD, padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
      <p style={{ ...EYEBROW, fontSize: 12 }}>How it works</p>
      <p style={{ margin: 0, fontSize: 14, color: '#334155', lineHeight: 1.6 }}>
        {steps.map((step, i) => <span key={step}>{i > 0 && ' → '}<strong style={{ fontWeight: 600 }}>{step}</strong></span>)}
      </p>
      <p style={{ margin: 0, fontSize: 13, color: '#64748B', lineHeight: 1.5 }}>Nothing runs without approval. Approvals expire after 24 hours. Checks run again right before the stop.</p>
    </section>
  )
}
