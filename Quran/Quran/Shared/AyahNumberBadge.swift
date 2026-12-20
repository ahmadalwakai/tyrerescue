import SwiftUI

/// The ornamental end-of-ayah marker: the ayah number in eastern Arabic-Indic
/// digits inside an eight-point rub-el-hizb style rosette.
struct AyahNumberBadge: View {
    let number: Int
    var tint: Color = .accentColor
    var size: CGFloat = 30

    var body: some View {
        ZStack {
            StarRosette()
                .fill(tint.opacity(0.12))
            StarRosette()
                .stroke(tint.opacity(0.55), lineWidth: 1)
            Text(ArabicText.digits(number))
                .font(.system(size: size * 0.38, weight: .semibold, design: .rounded))
                .foregroundStyle(tint)
                .monospacedDigit()
        }
        .frame(width: size, height: size)
        .accessibilityLabel(Text("آية \(number)"))
    }
}

/// Two overlaid squares forming an eight-point star (khatam / rub-el-hizb motif).
private struct StarRosette: Shape {
    func path(in rect: CGRect) -> Path {
        let c = CGPoint(x: rect.midX, y: rect.midY)
        let r = min(rect.width, rect.height) / 2
        var path = Path()
        for square in 0..<2 {
            let offset = Double(square) * .pi / 4
            for corner in 0..<4 {
                let angle = offset + Double(corner) * .pi / 2
                // Compute in Double, then convert once: mixing CGFloat (r, c)
                // with Double (cos/sin of a Double angle) makes `cos` ambiguous.
                let x = Double(c.x) + Double(r) * cos(angle)
                let y = Double(c.y) + Double(r) * sin(angle)
                let p = CGPoint(x: x, y: y)
                corner == 0 ? path.move(to: p) : path.addLine(to: p)
            }
            path.closeSubpath()
        }
        return path
    }
}

#Preview {
    HStack(spacing: 16) {
        AyahNumberBadge(number: 1)
        AyahNumberBadge(number: 7)
        AyahNumberBadge(number: 255, size: 40)
    }
    .padding()
}
