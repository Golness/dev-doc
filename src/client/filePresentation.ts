/** Filename heuristics supply UI filter labels, not authoritative document metadata. */
export function documentType(path: string): string {
  const name = path.split('/').at(-1)?.toLowerCase() ?? '';
  if (/\bcr\b|评审|review/.test(name)) {
    return 'reviewDoc';
  }
  if (/技术|设计|方案|design|tech/.test(name)) {
    return 'designDoc';
  }
  if (/需求|require|prd/.test(name)) {
    return 'requirementDoc';
  }
  return 'otherDoc';
}

export function fileSymbol(path: string) {
  const name = path.split('/').at(-1) ?? path;
  if (/\.(png|gif|webp|svg|jpeg|jpg)$/i.test(name)) return 'image';
  if (/\.(sql|json|js|tsx?|html|xml|yaml|yml|ini|toml)$/i.test(name)) return 'code';
  switch (documentType(path)) {
    case 'reviewDoc':
      return 'standards';
    case 'designDoc':
      return 'writing';
    case 'requirementDoc':
      return 'requirement';
    default:
      return 'document';
  }
}
