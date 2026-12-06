import * as buffers from './buffers.js';

/// A `@<tag>` region of comments. The parser does not interpret the content, readers pick tags by name.
export interface CommentTag {
    /// The index of the comment block in the parsed script
    blockId: number;
    /// The tag name, e.g. `vis`
    name: string;
    /// The content lines of the block joined with line breaks
    text: string;
    /// The byte offset of the block in the script text, including comment markers and tag lines
    offset: number;
    /// The byte length of the block
    length: number;
}

const decoder = new TextDecoder();

/// Read the tagged comment blocks of a parsed script. `bytes` is the UTF-8 encoded script text.
export function readCommentTags(parsed: buffers.parser.ParsedScript, bytes: Uint8Array): CommentTag[] {
    const tags: CommentTag[] = [];
    const block = new buffers.parser.CommentBlock();
    const line = new buffers.parser.TextSpan();
    for (let blockId = 0; blockId < parsed.commentBlocksLength(); ++blockId) {
        parsed.commentBlocks(blockId, block);
        if (block.blockType() !== buffers.parser.CommentBlockType.DASHQL_TAG) {
            continue;
        }
        const lines: string[] = [];
        for (let i = 0; i < block.linesCount(); ++i) {
            parsed.commentLines(block.linesBegin() + i, line);
            lines.push(decoder.decode(bytes.subarray(line.offset(), line.offset() + line.length())));
        }
        // Spans nested in a struct are never null
        const tagSpan = block.tagSpan()!;
        const textSpan = block.textSpan()!;
        tags.push({
            blockId,
            name: decoder.decode(bytes.subarray(tagSpan.offset(), tagSpan.offset() + tagSpan.length())),
            text: lines.join('\n'),
            offset: textSpan.offset(),
            length: textSpan.length(),
        });
    }
    return tags;
}
