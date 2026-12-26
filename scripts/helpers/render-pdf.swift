// Used by scripts/smoke-test-pi-pdf.js, compiled together with the app's PdfExport.swift:
// render-pdf <in.html> <pages> <out.pdf> writes the PDF and prints what PDFKit reads back from it.
import Cocoa
import PDFKit

let arguments = CommandLine.arguments
let app = NSApplication.shared
Task { @MainActor in
    do {
        let html = try String(contentsOfFile: arguments[1], encoding: .utf8)
        let data = try await PdfRenderer().render(html: html, pages: Int(arguments[2]) ?? 0)
        try data.write(to: URL(fileURLWithPath: arguments[3]))
        let document = PDFDocument(data: data)!
        let sheets = (0..<document.pageCount).map { index -> [String: Any] in
            let page = document.page(at: index)!
            let box = page.bounds(for: .mediaBox)
            return ["width": box.width, "height": box.height, "text": page.string ?? ""]
        }
        FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: sheets))
        exit(0)
    } catch {
        FileHandle.standardError.write(Data("\(error)\n".utf8))
        exit(1)
    }
}
app.run()
