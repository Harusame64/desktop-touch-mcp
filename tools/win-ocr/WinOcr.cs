using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

class Program
{
    static async Task<int> Main(string[] args)
    {
        Console.OutputEncoding = Encoding.UTF8;
        string lang = args.Length > 0 ? args[0] : "ja";

        // Read PNG bytes from stdin
        byte[] bytes;
        using (var ms = new MemoryStream())
        {
            using var stdin = Console.OpenStandardInput();
            stdin.CopyTo(ms);
            bytes = ms.ToArray();
        }

        if (bytes.Length == 0)
        {
            Console.Out.Write("{\"error\":\"no input\"}");
            return 1;
        }

        try
        {
            // Load PNG into WinRT InMemoryRandomAccessStream (no temp file)
            var ras = new InMemoryRandomAccessStream();
            using (var writer = new DataWriter(ras))
            {
                writer.WriteBytes(bytes);
                await writer.StoreAsync();
                await writer.FlushAsync();
                writer.DetachStream();
            }
            ras.Seek(0);

            // Decode to SoftwareBitmap in the format OcrEngine requires
            var decoder = await BitmapDecoder.CreateAsync(ras);
            // Use Ignore alpha so PrintWindow output (where alpha=0) is not zeroed out
            var bitmap = await decoder.GetSoftwareBitmapAsync(
                BitmapPixelFormat.Bgra8,
                BitmapAlphaMode.Ignore);

            // Create OCR engine — try requested language, fall back to profile languages
            var engine = OcrEngine.TryCreateFromLanguage(new Language(lang))
                         ?? OcrEngine.TryCreateFromUserProfileLanguages();

            if (engine == null)
            {
                Console.Out.Write("{\"error\":" + EscapeJson("OCR language pack not installed for: " + lang) + "}");
                return 2;
            }

            var ocrResult = await engine.RecognizeAsync(bitmap);

            var words = new List<string>();
            foreach (var line in ocrResult.Lines)
            {
                // Line-level statistics — sent as lineWordCount / lineCharCount, words line by line in order.
                // The server cuts the words into the engine's lines by lineWordCount and merges only
                // within a line (internal #454); lineCharCount is unused (#442). See README.
                // lineWordCount: number of OcrWord objects in this line
                // lineCharCount: length of OcrLine.Text (includes inter-word spaces)
                int lineWordCount = line.Words.Count;
                int lineCharCount = line.Text.Length;

                foreach (var word in line.Words)
                {
                    var r = word.BoundingRect;
                    // Round (not truncate) to avoid accumulated bbox drift
                    int x = (int)Math.Round(r.X);
                    int y = (int)Math.Round(r.Y);
                    int w = Math.Max(1, (int)Math.Round(r.Width));
                    int h = Math.Max(1, (int)Math.Round(r.Height));
                    words.Add(
                        "{\"text\":" + EscapeJson(word.Text) +
                        ",\"bbox\":{\"x\":" + x +
                        ",\"y\":" + y +
                        ",\"width\":" + w +
                        ",\"height\":" + h + "}" +
                        ",\"lineWordCount\":" + lineWordCount +
                        ",\"lineCharCount\":" + lineCharCount + "}");
                }
            }

            // internal #357: the engine falls back to a profile language when the one asked for has no pack
            // installed; the caller is told which language actually read the image.
            // The engine deskews the image before it reads, and the word rects are in the deskewed image: on
            // straight UI it finds ±1.6° and more, so a rect far from the centre is ~10-30 px off its ink. The
            // angle and the image size go out with the words, and the caller rotates each centre back by it.
            // NaN or Infinity would go out as bare tokens, which are not JSON: the whole read would fail.
            string textAngle = ocrResult.TextAngle.HasValue && double.IsFinite(ocrResult.TextAngle.Value)
                ? ocrResult.TextAngle.Value.ToString("R", CultureInfo.InvariantCulture)
                : "null";
            Console.Out.Write("{\"language\":" + EscapeJson(engine.RecognizerLanguage.LanguageTag) +
                              ",\"textAngle\":" + textAngle +
                              ",\"imageWidth\":" + bitmap.PixelWidth +
                              ",\"imageHeight\":" + bitmap.PixelHeight +
                              ",\"words\":[" + string.Join(",", words) + "]}");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Out.Write("{\"error\":" + EscapeJson(ex.Message) + "}");
            return 3;
        }
    }

    static string EscapeJson(string s)
    {
        var sb = new StringBuilder("\"");
        foreach (char c in s)
        {
            switch (c)
            {
                case '"':  sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n");  break;
                case '\r': sb.Append("\\r");  break;
                case '\t': sb.Append("\\t");  break;
                default:
                    if (c < 0x20)
                        sb.Append($"\\u{(int)c:x4}");
                    else
                        sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }
}
