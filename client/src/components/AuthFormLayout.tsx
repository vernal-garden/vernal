import { ReactNode, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { googleSignInHref } from '../lib/googleSignIn';
import { useConfig } from '../context/ConfigContext';
import { hasOperatorLinks } from '../lib/operatorLegal';
import { SIGNUP_OPERATOR, SIGNUP_OPERATOR_GOOGLE } from '../lib/selfHostCopy';
import OperatorLegalText from './OperatorLegalText';

const GoogleG = () => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
    <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4" />
    <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853" />
    <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z" fill="#FBBC05" />
    <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335" />
  </svg>
);

interface Props {
  title: string;
  returnTo?: string;
  // Focus the heading on mount, for a screen reader arriving from another step.
  focusHeading?: boolean;
  // The Google button, its Terms line and the "or" divider. Off for a screen
  // that only reports a result (an account just created).
  signInOptions?: boolean;
  children: ReactNode;
}

export default function AuthFormLayout({
  title,
  returnTo = '/',
  focusHeading = false,
  signInOptions = true,
  children,
}: Props) {
  const googleHref = googleSignInHref(returnTo);
  const { googleSignIn, official, operator } = useConfig();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusHeading) {
      headingRef.current?.focus();
    } else if (!googleSignIn) {
      // No Google button to lead the page: start on the email field, if this step has one.
      bodyRef.current?.querySelector<HTMLInputElement>('input[type="email"]')?.focus();
    }
  }, [focusHeading, googleSignIn]);

  return (
    <div style={{
      minHeight: '100vh',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      background: '#f5f5f0',
      padding: '1rem',
    }}>
      <div ref={bodyRef} style={{
        background: '#fff',
        borderRadius: '12px',
        padding: '2.5rem',
        width: '100%',
        maxWidth: '400px',
        boxShadow: '0 2px 12px rgba(0,0,0,0.08)',
      }}>
        <h1
          ref={headingRef}
          tabIndex={focusHeading ? -1 : undefined}
          style={{ margin: '0 0 1.5rem', fontSize: '1.5rem', fontWeight: 600, color: '#1a1a1a' }}>
          {title}
        </h1>

        {signInOptions && (
          <>
            {googleSignIn && (
              <a
                href={googleHref}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '0.5rem',
                  width: '100%',
                  padding: '0.625rem 1rem',
                  border: '1px solid #d1d5db',
                  borderRadius: '6px',
                  background: '#fff',
                  color: '#374151',
                  fontSize: '0.9375rem',
                  fontWeight: 500,
                  textDecoration: 'none',
                  boxSizing: 'border-box',
                }}
              >
                <GoogleG />
                Continue with Google
              </a>
            )}

            {(official || hasOperatorLinks(operator)) ? (
              <p
                data-testid="auth-legal-notice"
                style={{
                  margin: googleSignIn ? '0.75rem 0 0' : '0.75rem 0 1.25rem',
                  fontSize: '0.75rem',
                  lineHeight: 1.5,
                  color: '#9ca3af',
                  textAlign: 'center',
                }}
              >
                {official ? (
                  <>
                    By creating an account or continuing with Google, you agree to the{' '}
                    <Link to="/terms" style={{ color: '#4f7c3f', fontWeight: 500 }}>Terms</Link>
                    {' '}and acknowledge the{' '}
                    <Link to="/privacy" style={{ color: '#4f7c3f', fontWeight: 500 }}>Privacy Policy</Link>.
                  </>
                ) : (
                  <OperatorLegalText
                    template={googleSignIn ? SIGNUP_OPERATOR_GOOGLE : SIGNUP_OPERATOR}
                    operator={operator}
                    linkStyle={{ color: '#4f7c3f', fontWeight: 500 }}
                  />
                )}
              </p>
            ) : (
              <div aria-hidden="true" style={{ height: googleSignIn ? '0.75rem' : '2rem' }} />
            )}

            {googleSignIn && (
              <div style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.75rem',
                margin: '1.25rem 0',
                color: '#9ca3af',
                fontSize: '0.875rem',
              }}>
                <div style={{ flex: 1, height: '1px', background: '#e5e7eb' }} />
                or
                <div style={{ flex: 1, height: '1px', background: '#e5e7eb' }} />
              </div>
            )}
          </>
        )}

        {children}
      </div>
    </div>
  );
}
