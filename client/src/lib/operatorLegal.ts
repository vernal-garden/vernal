export interface OperatorInfo {
  name: string | null;
  termsUrl: string | null;
  privacyUrl: string | null;
}

export interface LegalSegment {
  text: string;
  href?: string;
}

const LINKED_PHRASE = 'terms and privacy policy';
const NAME_TOKEN = '{operatorName}';

// An operator with no name counts as having no URLs.
export function hasOperatorLinks(operator: OperatorInfo | null): boolean {
  return Boolean(operator && operator.name && (operator.termsUrl || operator.privacyUrl));
}

// Splits the template around "terms" and "privacy policy", which carry an href
// only when the operator gave that URL, then fills the name into the plain text.
export function operatorLegalSegments(template: string, operator: OperatorInfo | null): LegalSegment[] {
  const name = operator?.name ?? '';
  const fill = (s: string) => s.split(NAME_TOKEN).join(name);
  const at = template.indexOf(LINKED_PHRASE);
  if (at < 0) return [{ text: fill(template) }];

  const termsUrl = operator?.termsUrl || undefined;
  const privacyUrl = operator?.privacyUrl || undefined;
  const afterAt = at + LINKED_PHRASE.length;
  const segments: LegalSegment[] = [
    { text: fill(template.slice(0, at)) },
    { text: 'terms', href: termsUrl },
    { text: ' and ' },
    { text: 'privacy policy', href: privacyUrl },
    { text: fill(template.slice(afterAt)) },
  ];
  return segments.filter(s => s.text !== '');
}
