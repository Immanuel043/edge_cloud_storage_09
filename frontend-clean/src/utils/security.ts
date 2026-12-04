const ALLOWED_FILE_EXTENSIONS = [
  // Documents
  '.pdf', '.doc', '.docx', '.txt', '.rtf', '.odt',
  // Spreadsheets
  '.xls', '.xlsx', '.csv', '.ods',
  // Presentations
  '.ppt', '.pptx', '.odp',
  // Images
  '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.svg', '.webp', '.ico',
  // Videos
  '.mp4', '.avi', '.mkv', '.mov', '.wmv', '.flv', '.webm',
  // Audio
  '.mp3', '.wav', '.flac', '.aac', '.ogg', '.wma',
  // Archives
  '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2',
  // Code
  '.js', '.jsx', '.ts', '.tsx', '.html', '.css', '.json', '.xml', '.py', '.java', '.cpp', '.c', '.go', '.rs',
] as const;

const MAX_FILE_SIZE = 20 * 1024 * 1024 * 1024; // 20GB

/** Apply `step` until the string stops changing (defeats nested payloads like "<scr<script>ipt>"). */
const untilStable = (value: string, step: (v: string) => string): string => {
  let prev: string;
  let cur = value;
  do {
    prev = cur;
    cur = step(cur);
  } while (cur !== prev);
  return cur;
};

export const sanitizeInput = (input: unknown): unknown => {
  if (typeof input !== 'string') return input;

  // Drop tag-like runs, then every remaining angle bracket and quote. With no
  // '<' or '>' left, no element or attribute can be formed, whatever slipped
  // past the tag pattern.
  let result = untilStable(input, (v) => v.replace(/<[^<>]*>/g, ''));
  result = result.replace(/[<>"']/g, '');

  // Strip javascript:, data:, vbscript: URL schemes and inline event handlers.
  result = untilStable(result, (v) =>
    v.replace(/(?:javascript|data|vbscript)\s*:/gi, '').replace(/\bon\w+\s*=/gi, ''),
  );

  return result.trim();
};

export function sanitizeUrl(url: string): string {
  const trimmed = url.trim();
  // Check the scheme the way browsers parse it: leading C0 controls/spaces
  // are dropped and tabs/newlines removed anywhere, so "java\tscript:" and
  // "\x01javascript:" would otherwise run as javascript: URLs.
  // eslint-disable-next-line no-control-regex
  const scheme = trimmed.replace(/[\t\n\r]/g, '').replace(/^[\x00-\x20]+/, '');
  if (/^(javascript|data|vbscript):/i.test(scheme)) {
    return '';
  }
  return trimmed;
}

export const validateFileType = (file: File): boolean => {
  const fileName = file.name.toLowerCase();
  const extension = '.' + fileName.split('.').pop();
  return ALLOWED_FILE_EXTENSIONS.includes(extension as typeof ALLOWED_FILE_EXTENSIONS[number]);
};

export const validateFileSize = (file: File): boolean => {
  return file.size <= MAX_FILE_SIZE;
};

export const validateEmail = (email: string): boolean => {
  const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return re.test(email);
};

export const validatePassword = (password: string): boolean => {
  return password.length >= 8;
};

/**
 * Password strength requirements
 */
export interface PasswordRequirements {
  minLength: boolean;
  hasUppercase: boolean;
  hasLowercase: boolean;
  hasNumber: boolean;
  hasSpecial: boolean;
}

/**
 * Password strength validation result
 */
export interface PasswordStrengthResult {
  score: number;
  strength: 'weak' | 'fair' | 'good' | 'strong';
  feedback: string[];
  isValid: boolean;
  requirements: PasswordRequirements;
}

/**
 * Validates password strength and returns detailed feedback
 * @param password - The password to validate
 * @returns Detailed password strength analysis
 */
export const validatePasswordStrength = (password: string): PasswordStrengthResult => {
  const requirements: PasswordRequirements = {
    minLength: password.length >= 8,
    hasUppercase: /[A-Z]/.test(password),
    hasLowercase: /[a-z]/.test(password),
    hasNumber: /[0-9]/.test(password),
    hasSpecial: /[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password),
  };

  const feedback: string[] = [];
  if (!requirements.minLength) feedback.push('At least 8 characters');
  if (!requirements.hasUppercase) feedback.push('One uppercase letter');
  if (!requirements.hasLowercase) feedback.push('One lowercase letter');
  if (!requirements.hasNumber) feedback.push('One number');
  if (!requirements.hasSpecial) feedback.push('One special character (!@#$%^&*...)');

  // Calculate score (0-4)
  const metRequirements = Object.values(requirements).filter(Boolean).length;
  let score = 0;
  let strength: 'weak' | 'fair' | 'good' | 'strong' = 'weak';

  if (metRequirements >= 5) {
    score = 4;
    strength = 'strong';
  } else if (metRequirements >= 4) {
    score = 3;
    strength = 'good';
  } else if (metRequirements >= 3) {
    score = 2;
    strength = 'fair';
  } else if (metRequirements >= 2) {
    score = 1;
    strength = 'weak';
  }

  // Bonus for longer passwords
  if (password.length >= 12 && score < 4) {
    score = Math.min(score + 1, 4);
    if (score >= 3) strength = 'good';
    if (score >= 4) strength = 'strong';
  }

  return {
    score,
    strength,
    feedback,
    isValid: metRequirements >= 4, // Require at least 4 of 5 requirements
    requirements,
  };
};
