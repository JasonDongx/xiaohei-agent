import { LanguageDescription } from '@codemirror/language';
import { languages } from '@codemirror/language-data';

/** 按文件名找语言包；一些常见的特殊文件名补上。没有就是纯文本。 */
export function languageFor(filename: string): LanguageDescription | null {
  return (
    LanguageDescription.matchFilename(languages, filename) ??
    LanguageDescription.matchFilename(languages, SPECIAL_NAMES[filename.toLowerCase()] ?? '')
  );
}

// 点开头、没有扩展名的配置文件：# 注释和 key=value，按 properties 上色就够了。
const SPECIAL_NAMES: Record<string, string> = {
  '.gitignore': 'x.properties',
  '.gitattributes': 'x.properties',
  '.npmrc': 'x.properties',
  '.editorconfig': 'x.properties',
  '.env': 'x.properties',
  '.zshrc': 'x.sh',
  '.bashrc': 'x.sh',
};
