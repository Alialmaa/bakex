import { useState } from 'react'
import type { GetServerSideProps } from 'next'
import { hasValidSession } from '../../lib/auth'

const PURPLE = '#6C63FF'

export default function CashierLoginPage() {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [accessCode, setAccessCode] = useState('')
  const [step, setStep] = useState<'credentials' | 'code'>('credentials')
  const [showPass, setShowPass] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  /**
   * A bakery with an access code gets `200 { needs_code: true }` and NO cookie.
   * This page used to test `res.ok` alone, so it read that as success, sent the
   * browser to /cashier, and the page guard sent it straight back here — an
   * unbreakable loop with no message, and no field to enter the code in. A till
   * at any bakery with a code set could never be signed in.
   */
  const post = async (body: object) => {
    const res = await fetch('/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { res, data: await res.json().catch(() => ({} as any)) }
  }

  const handleLogin = async () => {
    setError('')
    if (!username.trim() || !password) { setError('أدخل اسم المستخدم وكلمة المرور'); return }
    setLoading(true)
    try {
      const { res, data } = await post({ username: username.trim(), password })
      if (res.ok && data.needs_code) setStep('code')
      else if (res.ok) window.location.href = '/cashier'
      else setError(data.error || 'بيانات غير صحيحة')
    } catch {
      setError('تعذّر الاتصال بالخادم')
    } finally { setLoading(false) }
  }

  const handleCode = async () => {
    setError('')
    if (!accessCode.trim()) { setError('أدخل كود الدخول'); return }
    setLoading(true)
    try {
      const { res, data } = await post({
        username: username.trim(), password, access_code: accessCode.trim(),
      })
      if (res.ok && !data.needs_code) window.location.href = '/cashier'
      else setError(data.error || 'كود الدخول غير صحيح')
    } catch {
      setError('تعذّر الاتصال بالخادم')
    } finally { setLoading(false) }
  }

  return (
    <div dir="rtl" style={{ minHeight: '100vh', background: '#f0f0ff', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 20, fontFamily: 'inherit' }}>

      <div style={{ textAlign: 'center', marginBottom: 32 }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 56, height: 56, background: PURPLE, borderRadius: 16, marginBottom: 12, fontSize: 26 }}>🖥️</div>
        <div style={{ fontSize: 22, fontWeight: 800, color: '#111', letterSpacing: -0.5 }}>نظام الكاشير</div>
        <div style={{ fontSize: 11, color: '#aaa', marginTop: 4 }}>CASHIER SYSTEM</div>
      </div>

      <div style={{ background: '#fff', borderRadius: 16, padding: '28px 32px', width: '100%', maxWidth: 360, boxShadow: '0 4px 24px rgba(108,99,255,0.08)', border: '0.5px solid #ebe9ff' }}>
        {error && (
          <div style={{ background: '#FEF0F0', border: '0.5px solid #FCA5A5', color: '#DC2626', borderRadius: 8, padding: '8px 12px', fontSize: 12, marginBottom: 14 }}>
            ⚠ {error}
          </div>
        )}

        {step === 'credentials' ? (
          <>
            <div style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 11, fontWeight: 500, color: '#666', marginBottom: 5 }}>اسم المستخدم</div>
              {/* autoCapitalize is not cosmetic here: iOS capitalises the first
                  letter of a text input by default, so a till on an iPad sent
                  `Ahmad` for an account named `ahmad` and was told the
                  credentials were invalid. */}
              <input
                type="text" value={username} onChange={e => setUsername(e.target.value)}
                placeholder="اسم المستخدم" dir="ltr"
                autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="username"
                onKeyDown={e => e.key === 'Enter' && handleLogin()}
                style={{ width: '100%', padding: '10px 12px', borderRadius: 9, border: '1px solid #ddd', fontSize: 13, boxSizing: 'border-box', outline: 'none' }}
              />
            </div>

            <div style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 11, fontWeight: 500, color: '#666', marginBottom: 5 }}>كلمة المرور</div>
              <div style={{ position: 'relative' }}>
                {/* Showing the password swaps the field to type="text", which on
                    iOS brings autocapitalisation and autocorrect with it — so
                    revealing a password could change the one submitted. */}
                <input
                  type={showPass ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)}
                  placeholder="••••••••" dir="ltr"
                  autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="current-password"
                  onKeyDown={e => e.key === 'Enter' && handleLogin()}
                  style={{ width: '100%', padding: '10px 40px 10px 12px', borderRadius: 9, border: '1px solid #ddd', fontSize: 13, boxSizing: 'border-box', outline: 'none' }}
                />
                {/* The field is dir="ltr", so the button sits on the right and
                    the padding above keeps it off the text. It used to be on
                    the left, covering the first characters typed. */}
                <button type="button" onClick={() => setShowPass(!showPass)}
                  aria-label={showPass ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'}
                  style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: '#aaa', fontSize: 14, lineHeight: 1 }}>
                  {showPass ? '🙈' : '👁'}
                </button>
              </div>
            </div>

            <button onClick={handleLogin} disabled={loading}
              style={{ width: '100%', background: PURPLE, color: '#fff', border: 'none', borderRadius: 10, padding: '12px', fontSize: 14, fontWeight: 700, cursor: 'pointer', opacity: loading ? 0.7 : 1 }}>
              {loading ? '...' : 'دخول →'}
            </button>
          </>
        ) : (
          <>
            <div style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 11, fontWeight: 500, color: '#666', marginBottom: 5 }}>كود دخول الفرع</div>
              <input
                type="text" value={accessCode} onChange={e => setAccessCode(e.target.value)}
                placeholder="------" dir="ltr" autoFocus
                autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="one-time-code"
                onKeyDown={e => e.key === 'Enter' && handleCode()}
                style={{ width: '100%', padding: '10px 12px', borderRadius: 9, border: '1px solid #ddd', fontSize: 15, letterSpacing: 2, textAlign: 'center', boxSizing: 'border-box', outline: 'none' }}
              />
            </div>

            <button onClick={handleCode} disabled={loading}
              style={{ width: '100%', background: PURPLE, color: '#fff', border: 'none', borderRadius: 10, padding: '12px', fontSize: 14, fontWeight: 700, cursor: 'pointer', opacity: loading ? 0.7 : 1 }}>
              {loading ? '...' : 'تأكيد →'}
            </button>

            <button type="button" onClick={() => { setStep('credentials'); setAccessCode(''); setError('') }}
              style={{ width: '100%', marginTop: 10, background: 'none', border: 'none', color: '#aaa', fontSize: 12, cursor: 'pointer' }}>
              → رجوع
            </button>
          </>
        )}
      </div>

      <button onClick={() => window.location.href = '/'}
        style={{ marginTop: 20, background: 'none', border: 'none', color: '#aaa', fontSize: 12, cursor: 'pointer' }}>
        ← العودة للرئيسية
      </button>
    </div>
  )
}

export const getServerSideProps: GetServerSideProps = async ({ req }) => {
  if (await hasValidSession(req as any))
    return { redirect: { destination: '/cashier', permanent: false } }
  return { props: {} }
}
