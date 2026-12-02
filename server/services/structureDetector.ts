/**
 * Structure Detection Service
 * Detects chapters, units, sections, genuine headings, and definitions while
 * rejecting SQL statements, mathematical formulas, table rows, code fences,
 * and short uppercase acronyms/technical tokens.
 */

export interface DetectedStructure {
  chapter?: string;
  section?: string;
  heading?: string;
  isList: boolean;
  isDefinition: boolean;
  isTable: boolean;
}

const SQL_STATEMENT_REGEX =
  /^(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|REVOKE|TRUNCATE|MERGE|WITH|FROM|WHERE|INNER\s+JOIN|LEFT\s+JOIN|RIGHT\s+JOIN|JOIN|GROUP\s+BY|ORDER\s+BY|HAVING|VALUES|SET|UNION|EXEC|EXECUTE|BEGIN|COMMIT|ROLLBACK)\b/i;

const MATH_OR_CODE_OPERATOR_REGEX =
  /(?:=|<=|>=|!=|<>|:=|->|=>|→|←|↔|∑|∫|√|±|×|÷|\^|\$\$|\\frac|\\sum|\\alpha|\\beta|\\theta|;\s*$)/;

export class StructureDetector {
  private isFormulaOrSqlOrMarkup(trimmed: string): boolean {
    if (!trimmed) return true;
    if (trimmed.startsWith('```') || trimmed.startsWith('|')) return true;
    if (SQL_STATEMENT_REGEX.test(trimmed)) return true;
    if (MATH_OR_CODE_OPERATOR_REGEX.test(trimmed)) return true;
    // Arithmetic formula patterns like "A + B", "x * y", "n / 2" (excluding normal slashes like "Input/Output")
    if (/\s[+*÷]\s/.test(trimmed)) return true;
    if (/^[A-Za-z_][A-Za-z0-9_]*\([^)]*\)$/.test(trimmed)) return true; // Function/relation signature e.g. R(A, B, C)
    return false;
  }

  /**
   * Confidently detects structure elements in a line of text.
   */
  detectLineStructure(line: string): { type: 'heading' | 'section' | 'definition' | 'normal'; title: string } {
    const rawTrimmed = line.trim();
    if (!rawTrimmed) {
      return { type: 'normal', title: '' };
    }

    // Unwrap standalone parenthesized structural banners like "(Part V.—The Union)"
    const parenBannerMatch = rawTrimmed.match(/^\(((?:part|chapter|unit|module|section|appendix|schedule)\b[^()]{2,80})\)$/i);
    const trimmed = parenBannerMatch ? parenBannerMatch[1].trim() : rawTrimmed;

    if (!trimmed || this.isFormulaOrSqlOrMarkup(trimmed)) {
      return { type: 'normal', title: '' };
    }

    // 1. Markdown headings: "# Title", "## Section", "### Subtopic"
    if (/^#{1,6}\s+\S/.test(trimmed)) {
      const cleanedHeading = trimmed.replace(/^#+\s*/, '').trim();
      if (!SQL_STATEMENT_REGEX.test(cleanedHeading)) {
        return { type: 'heading', title: cleanedHeading };
      }
      return { type: 'normal', title: '' };
    }

    // 2. Major structural divisions: Chapter, Unit, Module, Part, Lesson, Appendix, Schedule, Section
    const chapterMatch = trimmed.match(
      /^(?:chapter|unit|module|part|lesson|appendix)\s*(?:[-–—:\.]\s*)?(\d+|[IVXLCDM]+|[A-Z])(?:\s*[:.\-\–—]+\s*(.+)|\s*$)/i
    );
    if (chapterMatch && trimmed.length <= 90) {
      return { type: 'section', title: trimmed };
    }

    const scheduleMatch = trimmed.match(
      /^(?:(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|\d+(?:st|nd|rd|th)?)\s+schedule|schedule\s+(?:\d+|[IVXLCDM]+)|preamble)\b(?:\s*[:.\-\–—]+\s*(.+)|\s*$)/i
    );
    if (scheduleMatch && trimmed.length <= 90) {
      return { type: 'section', title: trimmed };
    }

    const namedSectionMatch = trimmed.match(
      /^(?:section|topic)\s*(?:[-–—:\.]\s*)?(\d+(?:\.\d+)*|[IVXLCDM]+)?\s*[:.\-\–—]+\s*([A-Za-z].{1,80})$/i
    );
    if (namedSectionMatch) {
      return { type: 'section', title: trimmed };
    }

    // 3. Numbered Section match: "1.1 Introduction", "3.2 Normalization", "4.2.1 BCNF"
    // Require the title portion to begin with a letter so decimals/numeric rows are excluded
    const sectionMatch = trimmed.match(/^(\d+(?:\.\d+)+)\s+([A-Za-z][A-Za-z0-9\s,\-\(\):&/]{1,80})$/);
    if (sectionMatch) {
      return { type: 'section', title: trimmed };
    }

    // 4. Genuine ALL-CAPS headings: require >= 2 alphabetic words (prevents short acronyms like ACID, BCNF, HTTP, DBMS)
    if (
      trimmed.length >= 8 &&
      trimmed.length <= 70 &&
      trimmed === trimmed.toUpperCase() &&
      /^[A-Z0-9\s\-\:\(\)\/&.]+$/.test(trimmed)
    ) {
      const alphaWords = trimmed.match(/[A-Z]{2,}/g) || [];
      if (alphaWords.length >= 2) {
        return { type: 'heading', title: trimmed };
      }
    }

    // 5. Definition / Theorem indicator: "Definition:", "Theorem 2.1:", "Example 1:"
    if (/^(definition|theorem|lemma|algorithm|corollary|example|proposition)\b(?:\s+\d+(?:\.\d+)*)?\s*[:\-]/i.test(trimmed)) {
      return { type: 'definition', title: trimmed.split(':')[0].trim() || trimmed };
    }

    return { type: 'normal', title: '' };
  }

  /**
   * Extracts headings and structural markers for an entire page, skipping fenced code blocks.
   */
  extractPageHeadings(pageText: string): string[] {
    const lines = pageText.split('\n');
    const headings: string[] = [];
    let inCodeFence = false;

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('```')) {
        inCodeFence = !inCodeFence;
        continue;
      }
      if (inCodeFence) continue;

      const struct = this.detectLineStructure(line);
      if (struct.type !== 'normal' && struct.title) {
        headings.push(struct.title);
      }
    }

    return headings;
  }
}

export const structureDetector = new StructureDetector();
