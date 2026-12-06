import XCTest
@testable import Quran

final class QuranLibraryTests: XCTestCase {
    let library = QuranLibrary.shared

    // MARK: Completeness

    func testLoads114Surahs() {
        XCTAssertEqual(library.surahs.count, 114)
    }

    func testTotalAyahCountIs6236() {
        let total = library.surahs.reduce(0) { $0 + $1.ayahs.count }
        XCTAssertEqual(total, 6236)
    }

    func testGlobalNumbersAreContiguous() {
        var expected = 1
        for surah in library.surahs {
            for ayah in surah.ayahs {
                XCTAssertEqual(ayah.globalNumber, expected,
                               "global number out of order at \(ayah.surah):\(ayah.number)")
                expected += 1
            }
        }
        XCTAssertEqual(expected - 1, 6236)
    }

    func testEverySurahResolvesByNumber() {
        for n in 1...114 { XCTAssertNotNil(library.surah(n)) }
    }

    // MARK: Basmala handling (display-time only; stored text is verbatim)

    func testFatihaHasNoSeparateBasmalaAndAyahOneIsTheBasmala() {
        let surah = library.surah(1)!
        XCTAssertFalse(surah.hasBismillah)
        let ayah = surah.ayah(1)!
        // Al-Faatiha's ayah 1 IS the Basmala; nothing is stripped.
        XCTAssertEqual(library.displayBody(ayah, in: surah), ayah.text)
        XCTAssertEqual(ayah.text, library.basmala)
    }

    func testAlBaqarahBasmalaIsLiftedFromAyahOne() {
        let surah = library.surah(2)!
        XCTAssertTrue(surah.hasBismillah)
        let ayah = surah.ayah(1)!
        XCTAssertTrue(ayah.text.hasPrefix(library.basmala),
                      "stored 2:1 should begin with the verbatim Basmala")
        let body = library.displayBody(ayah, in: surah)
        XCTAssertFalse(body.hasPrefix(library.basmala),
                       "the rendered body must not repeat the Basmala")
        XCTAssertTrue(ayah.text.count > body.count)
    }

    func testAtTawbahHasNoBasmala() {
        let surah = library.surah(9)!
        XCTAssertFalse(surah.hasBismillah)
        let ayah = surah.ayah(1)!
        XCTAssertEqual(library.displayBody(ayah, in: surah), ayah.text)
    }

    func testBasmalaInsideAnNamlVerseIsNotStripped() {
        // 27:30 contains the Basmala mid-surah; it is not ayah 1, so it stays whole.
        let surah = library.surah(27)!
        let ayah = surah.ayah(30)!
        XCTAssertEqual(library.displayBody(ayah, in: surah), ayah.text)
        // Derive the needle from the stored data (same Uthmani diacritics) rather
        // than hand-typing invisible marks: 27:30 embeds the Basmala's first word.
        let firstBasmalaWord = String(library.basmala.split(separator: " ")[0])
        XCTAssertTrue(ayah.text.contains(firstBasmalaWord))
    }

    // MARK: Translations & tafsir

    func testTranslationAndTafsirPresentForEveryAyah() {
        for surah in library.surahs {
            for ayah in surah.ayahs {
                XCTAssertNotNil(library.translation(ayah.ref), "missing EN for \(ayah.ref)")
                XCTAssertNotNil(library.tafsir(ayah.ref), "missing tafsir for \(ayah.ref)")
            }
        }
    }

    func testFullTextIsVerbatimStoredText() {
        let ref = AyahRef(surah: 2, ayah: 1)
        XCTAssertEqual(library.fullText(ref), library.ayah(ref)?.text)
    }

    // MARK: Search & normalisation

    func testSearchFindsCommonWord() {
        XCTAssertFalse(library.search("الله").isEmpty)
    }

    func testSearchIgnoresDiacritics() {
        // Searching without harakat still matches the diacritised stored text.
        XCTAssertFalse(library.search("الرحمن").isEmpty)
    }

    func testNormalizeFoldsAlefVariants() {
        XCTAssertEqual(ArabicText.normalize("أإآا"), "اااا")
    }

    func testNavigationJuzLookup() {
        XCTAssertEqual(library.firstAyah(ofJuz: 1), AyahRef(surah: 1, ayah: 1))
        XCTAssertNotNil(library.firstAyah(ofJuz: 30))
    }

    // MARK: Arabic digits

    func testEasternDigits() {
        XCTAssertEqual(ArabicText.digits(255), "٢٥٥")
        XCTAssertEqual(ArabicText.digits(0), "٠")
        XCTAssertEqual(ArabicText.digits(1446), "١٤٤٦")
    }

    // MARK: Audio sources

    func testAudioCandidatesPreferIslamicNetworkWhereAvailable() {
        let ayah = library.ayah(AyahRef(surah: 1, ayah: 1))!
        let alafasy = Reciters.find("Alafasy_128kbps")
        let urls = Reciters.audioCandidates(reciter: alafasy, ayah: ayah)
        XCTAssertEqual(urls.count, 2)
        XCTAssertEqual(urls.first?.host, "cdn.islamic.network")
        XCTAssertTrue(urls.allSatisfy { $0.scheme == "https" })
    }

    func testAudioCandidatesFallBackToEveryAyahOnly() {
        let ayah = library.ayah(AyahRef(surah: 1, ayah: 1))!
        let sudais = Reciters.find("Abdurrahmaan_As-Sudais_192kbps")
        let urls = Reciters.audioCandidates(reciter: sudais, ayah: ayah)
        XCTAssertEqual(urls.count, 1)
        XCTAssertEqual(urls.first?.host, "everyayah.com")
    }
}
