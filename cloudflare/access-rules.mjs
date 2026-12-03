export const OWNER_EMAIL = 'insights@lodhaglobal.com';
export const EXPORT_FORMATS = ['pdf', 'excel', 'csv', 'print'];
export const REPORT_PAGES = [
  'dashboard', 'items', 'sales', 'expenses', 'income-statement',
  'arap', 'sundry-debtors', 'workshop', 'booking', 'mindmap', 'budget', 'gallery', 'stock-upload',
];

export function normalizeEmail(value) {
  if (typeof value !== 'string') return '';
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

export function cleanPermissions(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid permissions.');
  if (typeof input.enabled !== 'boolean' || !Array.isArray(input.formats) || !Array.isArray(input.pages)) {
    throw new Error('Invalid permissions.');
  }
  const formats = [...new Set(input.formats)];
  const pages = [...new Set(input.pages)];
  if (formats.some(x => !EXPORT_FORMATS.includes(x)) || pages.some(x => !REPORT_PAGES.includes(x))) {
    throw new Error('Unknown format or report page.');
  }
  if (input.enabled && (!formats.length || !pages.length)) throw new Error('Choose a format and a report page.');
  return { enabled: input.enabled, formats, pages };
}

export function canExport(permissions, format, page) {
  return !!permissions?.enabled && EXPORT_FORMATS.includes(format) && REPORT_PAGES.includes(page)
    && permissions.formats.includes(format) && permissions.pages.includes(page);
}

export function sameOrigin(request, siteOrigin) {
  try {
    const origin = request.headers.get('origin');
    return !!origin && new URL(origin).origin === new URL(siteOrigin).origin;
  } catch { return false; }
}

export function directExportRoute(path, method, searchParams) {
  if (path === '/api/export') {
    return method === 'GET' && (searchParams.get('format') || 'csv') === 'csv'
      ? { format: 'csv', page: 'sales' } : false;
  }
  const budget = path.match(/^\/api\/budget\/export\/(excel|pdf)$/);
  if (budget) return method === 'GET' ? { format: budget[1], page: 'budget' } : false;
  return null;
}
