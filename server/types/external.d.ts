declare module 'mammoth' {
  export function convertToMarkdown(input: { buffer: Buffer }): Promise<{ value: string }>;
  export function extractRawText(input: { buffer: Buffer }): Promise<{ value: string }>;
  const mammoth: {
    convertToMarkdown: typeof convertToMarkdown;
    extractRawText: typeof extractRawText;
  };
  export default mammoth;
}

declare module 'word-extractor' {
  class WordExtractor {
    extract(filePath: string): Promise<{ getBody(): string }>;
  }
  export default WordExtractor;
}
