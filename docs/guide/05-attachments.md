# Showing CrowdCode™ what you see

You can give the model more than text: documents, screenshots, photos, audio and video.

## Three ways to attach

- **Paste** with **Ctrl+V** or **Alt+V** (Windows Terminal keeps Ctrl+V for itself, so use Alt+V there), or type `/paste`. A screenshot or a copied file appears in your message as `@path`.
- **Drop** a file onto the terminal window. Its path appears in your message.
- **Name** a file with `@`, for example `@docs/spec.pdf what does section 3 require?`. Any file works this way. A bare full path to a picture, sound, video or document is attached too.

A multi-line paste stays one message.

## What the model gets

| You attach | The model gets |
|---|---|
| PDF, Word, Excel, PowerPoint, OpenDocument, HTML | The text inside it |
| Text and code files (with `@`) | The file's text |
| Pictures, audio, video | The file itself, if the model can see or hear; otherwise a description or transcript from your media model |

Coding models usually read only text. If you set up a media model (see *Setting up your models*), it describes each picture and transcribes each recording word for word, and the coding model reads that. If no model can read an attachment, the message is not sent, and CrowdCode™ tells you what to set up.

**PDFs:** installing poppler's `pdftotext` gives the best text. Without it, CrowdCode™ uses its own reader, which handles most modern PDFs. Scanned PDFs have no text; attach screenshots of their pages instead.

## Limits

Pictures up to 20 MB, audio up to 25 MB, video up to 100 MB, documents up to 50 MB. Very long documents are cut at 60,000 characters, and the model is told how much was left out.

## Privacy

Attachments go only to your own model servers. Run receipts record a fingerprint (digest) of each attachment. Fine-tuning candidates keep the text but never the picture, audio or video itself.
