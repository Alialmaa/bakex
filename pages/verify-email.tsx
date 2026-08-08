import { useState } from 'react'
import { useRouter } from 'next/router'

const GREEN = '#16a679'

/**
 * What the verification link lands on.
 *
 * The version this replaces had a flaw that made a broken flow look fine:
 * anything other than an explicit error fell through to "تم تأكيد البريد
 * الإلكتروني!", so visiting the page with no parameters at all — or after a
 * redirect that lost them — announced success for something that never
 * happened.
 *
 * Every state is now explicit, and the ones a person can act on carry the
 * resend form rather than a dead end.
 */

type State = 'ok' | 'already' | 'invalid' | 'expired' | 'failed' | 'pending'

const COPY: Record<State, { title: string; body: string; tone: 'good' | 'bad' | 'wait' }> = {
  ok: {
    title: 'تم تأكيد بريدك الإلكتروني',
    body: 'حسابك جاهز — سجّل الدخول وابدأ.',
    tone: 'good',
  },
  already: {
    title: 'بريدك مؤكَّد مسبقاً',
    body: 'لا حاجة لفعل شيء. يمكنك تسجيل الدخول مباشرة.',
    tone: 'good',
  },
  expired: {
    title: 'انتهت صلاحية الرابط',
    body: 'الرابط صالح ٢٤ ساعة من إرساله. اطلب رابطاً جديداً بإدخال بريدك أدناه.',
    tone: 'bad',
  },
  invalid: {
    title: 'الرابط غير صالح',
    body: 'قد يكون الرابط ناقصاً، أو استُبدل برابط أحدث. اطلب رابطاً جديداً بإدخال بريدك أدناه.',
    tone: 'bad',
  },
  failed: {
    title: 'تعذّر إتمام التأكيد',
    body: 'حدث خلل عندنا، لا في رابطك. حاول مرة أخرى بعد قليل، وإن تكرّر راسلنا.',
    tone: 'bad',
  },
  pending: {
    title: 'تحقّق من بريدك الإلكتروني',
    body: 'أرسلنا لك رابط التأكيد. افتحه لتفعيل حسابك — وراجع مجلد الرسائل غير المرغوب فيها إن لم تجده.',
    tone: 'wait',
  },
}

export default function VerifyEmailPage() {
  const router = useRouter()
  const { success, error } = router.query

  const state: State =
    success === 'already' ? 'already'
    : success ? 'ok'
    : error === 'expired' ? 'expired'
    : error === 'failed' ? 'failed'
    : error === 'invalid' ? 'invalid'
    : 'pending'

  const copy = COPY[state]
  const canResend = state === 'expired' || state === 'invalid' || state === 'pending'

  const [email, setEmail] = useState('')
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(false)
  const [problem, setProblem] = useState('')

  const resend = async () => {
    if (!email.trim()) return
    setSending(true)
    setProblem('')
    try {
      const res = await fetch('/api/auth/resend-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim() }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) setSent(true)
      else setProblem(data.error || 'تعذّر الإرسال. حاول لاحقاً.')
    } catch {
      setProblem('تعذّر الاتصال بالخادم.')
    } finally {
      setSending(false)
    }
  }

  return (
    <div dir="rtl" className="wrap">
      <div className="col">
        <div className="brand">
          <div className="mark">🍞</div>
          <div className="name">Bake<span style={{ color: GREEN }}>x</span></div>
        </div>

        <div className="card">
          <div className={`icon ${copy.tone}`}>
            {copy.tone === 'good' ? (
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke={GREEN} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
            ) : copy.tone === 'bad' ? (
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#dc2626" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
            ) : (
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#d97706" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 4h16v16H4z"/><polyline points="4 6 12 13 20 6"/></svg>
            )}
          </div>

          <div className="title">{copy.title}</div>
          <div className="body">{copy.body}</div>

          {canResend && (
            sent ? (
              <div className="done">
                إن كان هذا البريد مسجّلاً لدينا وغير مؤكَّد، فقد أرسلنا إليه رابطاً جديداً الآن.
              </div>
            ) : (
              <div className="resend">
                <input
                  type="email" dir="ltr" value={email} placeholder="بريدك الإلكتروني"
                  onChange={e => setEmail(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') resend() }}
                />
                <button onClick={resend} disabled={sending || !email.trim()}>
                  {sending ? 'جارٍ الإرسال…' : 'أرسل رابطاً جديداً'}
                </button>
              </div>
            )
          )}

          {problem && <div className="problem">{problem}</div>}

          <button className="login" onClick={() => router.push('/login')}>تسجيل الدخول</button>
        </div>
      </div>

      <style jsx>{`
        .wrap {
          min-height: 100vh; background: #f5f5f3; display: flex;
          align-items: center; justify-content: center; padding: 20px;
          font-family: var(--font-ui);
        }
        .col { width: 400px; max-width: 100% }
        .brand { text-align: center; margin-bottom: 28px }
        .mark {
          display: inline-flex; align-items: center; justify-content: center;
          width: 52px; height: 52px; background: ${GREEN}; border-radius: 14px;
          margin-bottom: 12px; font-size: 24px;
        }
        .name { font-size: 24px; font-weight: 700; letter-spacing: -0.5px }

        .card {
          background: #fff; border-radius: 16px; border: 1px solid #e2e8f0;
          padding: 32px; box-shadow: 0 1px 4px rgba(0,0,0,0.06); text-align: center;
        }
        .icon {
          width: 56px; height: 56px; border-radius: 99px; margin: 0 auto 16px;
          display: flex; align-items: center; justify-content: center;
        }
        .icon.good { background: rgba(22,166,121,0.1) }
        .icon.bad { background: #fef2f2 }
        .icon.wait { background: #fffbeb }

        .title { font-size: 16px; font-weight: 700; color: #0f172a; margin-bottom: 8px }
        .body { font-size: 13.5px; color: #475569; line-height: 1.8; margin-bottom: 20px }

        .resend { display: flex; flex-direction: column; gap: 8px; margin-bottom: 18px }
        .resend input {
          border: 1.5px solid #e2e8f0; border-radius: 10px; padding: 11px 13px;
          font-size: 14px; font-family: inherit; color: #0f172a; width: 100%;
        }
        .resend input:focus { outline: none; border-color: ${GREEN} }
        .resend button {
          background: #fff; color: #0f172a; border: 1.5px solid #e2e8f0;
          border-radius: 10px; padding: 11px; font-size: 13.5px; font-weight: 700;
          cursor: pointer; font-family: inherit;
        }
        .resend button:hover:not(:disabled) { border-color: ${GREEN}; color: ${GREEN} }
        .resend button:disabled { opacity: 0.5; cursor: default }

        .done {
          background: rgba(22,166,121,0.08); border: 1px solid rgba(22,166,121,0.25);
          border-radius: 10px; padding: 12px; font-size: 13px; color: #0f7a5c;
          line-height: 1.8; margin-bottom: 18px;
        }
        .problem {
          background: #fef2f2; border: 1px solid #fecaca; border-radius: 10px;
          padding: 10px 12px; font-size: 13px; color: #b91c1c; margin-bottom: 16px;
        }

        .login {
          background: ${GREEN}; color: #fff; border: none; border-radius: 10px;
          padding: 11px 28px; font-size: 14px; font-weight: 700; cursor: pointer;
          font-family: inherit;
        }
      `}</style>
    </div>
  )
}
