package top.jinso.tacit.i18n

import java.util.regex.Pattern

// Include letters with CJK Script_Extensions and a different primary Script.
// The letter check excludes shared punctuation such as U+30FB.
private const val CJK_LETTER = "[\\p{L}&&[\\p{IsHan}\\p{IsHiragana}\\p{IsKatakana}\\p{IsHangul}〆〱〲〳〴〵〼ーｰﾞﾟ]]|〇"
private const val LATIN_ALNUM = "(?:\\p{IsLatin}\\p{M}*|[0-9０-９])+"
private val speechTokens = Pattern.compile("($CJK_LETTER)|$LATIN_ALNUM")

internal fun speechUnits(text: String): Int {
    // One matcher per string. Counting a long Chinese conversation needs no match object per character.
    val tokens = speechTokens.matcher(text)
    var units = 0
    while (tokens.find()) units += if (tokens.start(1) < 0) 2 else 1
    return units
}
