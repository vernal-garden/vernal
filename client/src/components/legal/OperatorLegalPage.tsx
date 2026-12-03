import { useConfig } from '../../context/ConfigContext';
import { hasOperatorLinks } from '../../lib/operatorLegal';
import { LEGAL_RUN_BY, LEGAL_RUN_INDEPENDENTLY } from '../../lib/selfHostCopy';
import OperatorLegalText from '../OperatorLegalText';
import LegalPageLayout, { P, legalLinkStyle } from './LegalPageLayout';

// /terms and /privacy on a copy that isn't run by vernal.garden.
export default function OperatorLegalPage({ title, testId }: { title: string; testId: string }) {
  const { operator } = useConfig();
  return (
    <LegalPageLayout title={title} testId={testId} showUpdated={false}>
      <P>
        {hasOperatorLinks(operator) ? (
          <OperatorLegalText template={LEGAL_RUN_BY} operator={operator} linkStyle={legalLinkStyle} />
        ) : (
          LEGAL_RUN_INDEPENDENTLY
        )}
      </P>
    </LegalPageLayout>
  );
}
