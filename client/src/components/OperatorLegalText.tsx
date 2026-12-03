import type { CSSProperties } from 'react';
import { operatorLegalSegments, type OperatorInfo } from '../lib/operatorLegal';

interface Props {
  template: string;
  operator: OperatorInfo | null;
  linkStyle: CSSProperties;
}

export default function OperatorLegalText({ template, operator, linkStyle }: Props) {
  return (
    <>
      {operatorLegalSegments(template, operator).map((seg, i) =>
        seg.href ? (
          <a key={i} href={seg.href} target="_blank" rel="noopener noreferrer" style={linkStyle}>
            {seg.text}
          </a>
        ) : (
          seg.text
        ),
      )}
    </>
  );
}
