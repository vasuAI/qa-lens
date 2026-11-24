// FoodGo iOS demo for trying the iOS agent. Deliberate bugs:
//  1. Log in with both fields empty: nothing happens and no message is shown.
//  2. "Today's offers" crashes the app (index out of range).
//  3. After login, Profile > "Edit address" saves an invalid email ("qa.test") without a message.
// Demo-only login: demo@foodgo.test / FoodGoDemo2026 (same as the web demo).
import SwiftUI

@main
struct FoodGoDemoApp: App {
    var body: some Scene { WindowGroup { LoginView() } }
}

struct LoginView: View {
    @State private var email = ""
    @State private var password = ""
    @State private var error = ""
    @State private var loggedIn = false

    var body: some View {
        NavigationStack {
            if loggedIn {
                OrdersView()
            } else {
                VStack(alignment: .leading, spacing: 16) {
                    Text("Welcome back").font(.largeTitle).bold()
                    Text("Log in to continue").foregroundStyle(.secondary)
                    TextField("Email", text: $email)
                        .textFieldStyle(.roundedBorder)
                        .keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("email")
                    SecureField("Password", text: $password)
                        .textFieldStyle(.roundedBorder)
                        .accessibilityIdentifier("password")
                    Button("Log in") {
                        if email.isEmpty && password.isEmpty { return } // bug 1: no message
                        if email == "demo@foodgo.test" && password == "FoodGoDemo2026" {
                            loggedIn = true
                        } else {
                            error = "Email or password is wrong."
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    if !error.isEmpty { Text(error).foregroundStyle(.red) }
                    NavigationLink("Forgot password?") { ForgotView() }
                    NavigationLink("Today's offers") { OffersView() }
                    Spacer()
                }
                .padding(24)
            }
        }
    }
}

struct ForgotView: View {
    @State private var email = ""
    @State private var message = ""
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Reset password").font(.title).bold()
            TextField("Email", text: $email)
                .textFieldStyle(.roundedBorder)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Send link") {
                message = email.contains("@") && email.contains(".") ? "Check your email for a reset link." : "Enter a valid email address."
            }
            .buttonStyle(.borderedProminent)
            if !message.isEmpty { Text(message) }
            Spacer()
        }
        .padding(24)
    }
}

struct OffersView: View {
    private let offers: [String] = []
    var body: some View { Text(offers[0]) } // bug 2: crashes
}

struct OrdersView: View {
    var body: some View {
        List {
            Text("Paneer Tikka · ₹249 · Delivered")
            Text("Veg Biryani · ₹199 · On the way")
            NavigationLink("Profile") { ProfileView() }
        }
        .navigationTitle("Your orders")
    }
}

struct ProfileView: View {
    var body: some View {
        List {
            Text("Demo Customer")
            NavigationLink("Edit address") { AddressView() }
        }
        .navigationTitle("Profile")
    }
}

struct AddressView: View {
    @State private var name = ""
    @State private var email = ""
    @State private var pincode = ""
    @State private var message = ""
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Delivery address").font(.title).bold()
            TextField("Full name", text: $name).textFieldStyle(.roundedBorder)
            TextField("Email for updates", text: $email)
                .textFieldStyle(.roundedBorder)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            TextField("Pincode", text: $pincode).textFieldStyle(.roundedBorder).keyboardType(.numberPad)
            Button("Save") {
                if name.isEmpty && email.isEmpty && pincode.isEmpty { message = "Fill in your address."; return }
                message = "Address saved." // bug 3: any email is accepted
            }
            .buttonStyle(.borderedProminent)
            if !message.isEmpty { Text(message) }
            Spacer()
        }
        .padding(24)
    }
}
