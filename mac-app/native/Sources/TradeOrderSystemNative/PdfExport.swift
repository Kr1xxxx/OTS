import Cocoa
import PDFKit
import UniformTypeIdentifiers
import WebKit

/// Turns finished HTML from the page into a PDF: an invisible web view lays it out, and every A4 sheet in it becomes
/// one PDF page. scripts/smoke-test-pi-pdf.js compiles this file on its own and looks at what comes out.
@MainActor
final class PdfRenderer: NSObject, WKNavigationDelegate {
    /// One CSS pixel is one PDF point, so this is A4. The page lays its sheets out at the same size (`piPage`).
    private static let sheet = CGSize(width: 595, height: 842)
    private var loading: CheckedContinuation<Void, Error>?

    struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ text: String) { errorDescription = text }
    }

    func render(html: String, pages: Int) async throws -> Data {
        guard !html.isEmpty, (1...60).contains(pages) else { throw Failure("内容太长或者是空的") }
        let configuration = WKWebViewConfiguration()
        // Text and one embedded picture: no scripts, nothing kept, nothing loaded from elsewhere.
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        configuration.websiteDataStore = .nonPersistent()
        let size = CGRect(x: 0, y: 0, width: Self.sheet.width, height: Self.sheet.height * CGFloat(pages))
        let webView = WKWebView(frame: size, configuration: configuration)
        webView.navigationDelegate = self
        try await withCheckedThrowingContinuation { continuation in
            loading = continuation
            webView.loadHTMLString(html, baseURL: nil)
        }
        let document = PDFDocument()
        for index in 0..<pages {
            let part = WKPDFConfiguration()
            part.rect = CGRect(x: 0, y: Self.sheet.height * CGFloat(index), width: Self.sheet.width, height: Self.sheet.height)
            let data = try await webView.pdf(configuration: part)
            guard let page = PDFDocument(data: data)?.page(at: 0) else { throw Failure("第 \(index + 1) 页没有排出来") }
            document.insert(page, at: index)
        }
        guard let data = document.dataRepresentation() else { throw Failure("PDF 没有做出来") }
        return data
    }

    private func loaded(_ result: Result<Void, Error>) {
        loading?.resume(with: result)
        loading = nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded(.success(())) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { loaded(.failure(error)) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { loaded(.failure(error)) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { loaded(.failure(Failure("排版中断了，请再点一次"))) }
}

/// 「出 PI」: makes the PDF, then asks where to save it. The saved file opens at once, because it goes to a customer and
/// should be looked at before it is sent.
@MainActor
enum PdfExport {
    /// The name of the saved file, or nil when the panel was cancelled.
    static func save(html: String, pages: Int, name: String, over window: NSWindow) async throws -> String? {
        let data = try await PdfRenderer().render(html: html, pages: pages)
        // One line the check of the built app waits for (scripts/smoke-test-real-app.js).
        FileHandle.standardError.write(Data("OTS: PDF ready, \(data.count) bytes\n".utf8))
        guard window.attachedSheet == nil else { throw PdfRenderer.Failure("请先关闭当前对话框，再点一次") }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name
        panel.allowedContentTypes = [.pdf]
        panel.canCreateDirectories = true
        guard await panel.beginSheetModal(for: window) == .OK, let url = panel.url else { return nil }
        try data.write(to: url, options: .atomic)
        NSWorkspace.shared.open(url)
        return url.lastPathComponent
    }
}
