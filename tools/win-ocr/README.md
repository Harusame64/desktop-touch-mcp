# win-ocr

C# console application wrapping Windows.Media.Ocr (WinRT).

## Input / Output

**Input**: PNG bytes on stdin.  
**Output**: JSON on stdout — `{"language": "<tag of the engine that read>", "textAngle": <degrees or null>, "imageWidth": <px>, "imageHeight": <px>, "words": [...]}` or `{"error": "..."}`. With no OCR pack for the language asked, the engine of a user profile language reads, and `language` names it.

`textAngle` is `OcrResult.TextAngle`: the engine deskews the image before reading, and the word rects are in the deskewed image (it finds ±1.6° and more even on straight UI). The caller rotates each rect's centre back by +textAngle about the image's centre (`undoTextAngle` in `src/engine/ocr-bridge.ts`).

Each word object:
```json
{
  "text": "NORTH",
  "bbox": {"x": 10, "y": 5, "width": 50, "height": 12},
  "lineWordCount": 3,
  "lineCharCount": 25
}
```

## Line quality statistics

`lineWordCount` and `lineCharCount` are added per-word and reflect the
`OcrLine` they belong to.

| Field | Definition |
|---|---|
| `lineWordCount` | `OcrLine.Words.Count` — number of word tokens in this line |
| `lineCharCount` | `OcrLine.Text.Length` — full line text length including spaces |

Words are sent line by line, in order. The server cuts the list into the
engine's lines by `lineWordCount` (`runOcr` → `OcrWord.line`) and merges words
only within a line (internal #454): the engine puts each row in its own line,
where grouping by height chained two rows through another column's words.
Without the counts it falls back to grouping by height, so keep
`lineWordCount` and the line-by-line order.

`lineCharCount` is not used. A word-density confidence penalty
(`lineWordCount / lineCharCount`) was written for over-split ASCII lines but
never ran, and was removed (internal #442): Windows OCR gives Japanese one word
per character with a space between each, and spaced page numbers
(`"1 2 3 4 5 6"`, 6 words, 11 chars) read as a dense line, so it flagged
correct reads.

## Build

```bash
cd tools/win-ocr
dotnet publish -c Release -o ../../bin/
```

Requires .NET 8+ and Windows SDK (Windows.Media.Ocr).
The resulting `../../bin/win-ocr.exe` is committed to the repository.
