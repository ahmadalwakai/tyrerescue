import Foundation

/// Fixed rules from merchant names and product words to a category. When they do
/// not settle on one, the user chooses.
enum CategoryRules {
    struct Rule {
        let category: String
        let merchants: Pattern
        let items: Pattern

        init(_ category: String, merchants: String, items: String) {
            self.category = category
            self.merchants = Pattern("\\b(?:\(merchants))\\b")
            self.items = Pattern("\\b(?:\(items))\\b")
        }
    }

    /// In order of priority for merchant names.
    static let rules: [Rule] = [
        Rule(
            "Fuel",
            merchants: "shell|bp|esso|texaco|applegreen|gulf|jet|petrol|filling station|fuel",
            items: "unleaded|diesel|petrol|e10|e5|premium fuel|adblue"
        ),
        Rule(
            "Tyres & Parts",
            merchants: "tyres?|euro car parts|gsf car parts|car parts|motor factors|exhausts?",
            items: "tyres?|valves?|brake pads?|brake discs?|oil filter|air filter|wiper blades?|spark plugs?|wheel nuts?"
        ),
        Rule(
            "Tools & Equipment",
            merchants: "screwfix|toolstation|trade ?point|machine mart|tool ?store|tools|hire station|hss|b&q|wickes",
            items: "drill|spanner|socket|wrench|hammer|screwdriver|saw|blades?|ratchet|pliers|torque|grinder|compressor|trolley jack|axle stands?|work ?light"
        ),
        Rule(
            "Meals",
            merchants: "mcdonald'?s|kfc|burger king|greggs|costa|starbucks|subway|pret|nando'?s|restaurant|cafe|café|coffee|pizza|bakery|takeaway",
            items: "coffee|latte|cappuccino|sandwich|burger|meal deal|pizza|fries"
        ),
        Rule(
            "Office",
            merchants: "staples|ryman|viking|stationery|post office",
            items: "paper|toner|ink cartridge|envelopes?|stamps?|notebook|biros?|printer"
        ),
        Rule(
            "Travel",
            merchants: "trainline|ncp|ringgo|paybyphone|parking|car park|uber|taxi|premier inn|travelodge|hotel|airways|railway",
            items: "parking|toll|congestion charge|train ticket|day return"
        ),
        Rule(
            "Vehicle",
            merchants: "mot|autocentre|garage|car wash|dvla|kwik fit|halfords autocentre",
            items: "mot|car wash|valet|screenwash|antifreeze|engine oil|vehicle service"
        )
    ]

    static func category(merchant: String?, items: [String]) -> String? {
        if let merchant, let rule = rules.first(where: { $0.merchants.matches(merchant) }) {
            return rule.category
        }
        let scores = rules.map { rule in (rule.category, items.filter(rule.items.matches).count) }
        guard let best = scores.max(by: { $0.1 < $1.1 }), best.1 > 0,
              scores.filter({ $0.1 == best.1 }).count == 1 else { return nil }
        return best.0
    }
}
